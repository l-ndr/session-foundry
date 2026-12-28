import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { Entry } from '../catalog.js';
import type { Connection } from '../sync/connect.js';
import type { RemoteClient } from './client.js';
import { isHidden, pendingAfter, requestId, type LiveEvent, type Waiting } from './protocol.js';
import { Nudges, type WebSocketCtor } from './realtime.js';
import { untilAnswered } from '../sync/supabase.js';
import { LOG_SAYS_WHY, oneLine, relativeTime } from '../util.js';

/**
 * sf attach: a terminal onto a session on any machine (one sf hosts, a
 * Claude background session, or one open in a terminal there). It first
 * shows what Supabase already has of the turn in progress, with its age, then
 * tells the session's machine it is attached (an attach command, renewed
 * every minute). While attached, that machine follows the session's
 * transcript and sends every step (commands with their output, edits with
 * their diffs, plans) as live events, and holds messages from anyone else
 * until we leave. Each typed line goes as a message, the way sf send would,
 * marked as ours so it isn't held; a few slash commands and keys cover the
 * rest. These are the same signed, encrypted commands and live events as
 * everywhere else, so the session's own machine decides everything.
 * Leaving (Ctrl-D, /detach) tells it so and leaves the session running.
 *
 * It waits on the same Realtime channel as sf replies --wait (a nudge per
 * live event), and looks every second where Realtime isn't there.
 */

const ATTACH_HELP =
  'Type a message and press Enter. Ctrl-O shows every step, or folds them again. When it waits on an approval, y allows, a allows for the rest of the session, n [why] refuses (or /approve, /always, /deny [why]). Esc or /stop interrupts; /now <text> interrupts with a message. /detach (or Ctrl-D) leaves it running.';

/** How often the attach is renewed; the machine keeps it for ATTACH_LEASE_MS (service.ts). */
const RENEW_MS = 60_000;

/** Without Realtime, how often it looks for new events. */
const POLL_MS = 1000;
/** With Realtime, it still looks this often, in case a nudge was lost. */
const SAFETY_MS = 15_000;

export interface AttachIo {
  input: Readable;
  /** A terminal to edit the line in: then Esc interrupts and output keeps the typed line. */
  output?: Writable;
  /** Shows one live event of the session. */
  show: (ev: LiveEvent) => void;
  /** A line from sf itself. */
  say: (text: string) => void;
  /** The line the steps fold into, drawn again in place as it counts (Fold). */
  fold?: (text: string) => void;
}

type Parsed = { kind: 'send'; text: string; now?: boolean } | { kind: 'answer'; decision: 'allow' | 'always' | 'deny'; message?: string } | { kind: 'stop' } | { kind: 'detach' } | { kind: 'help' } | { kind: 'none' };

/**
 * What a typed line asks for. A line starting with // sends the text after the
 * first slash as is. While an approval waits (approval: true), y, a and n [why]
 * answer it.
 */
export function parseLine(line: string, o: { approval?: boolean } = {}): Parsed | { kind: 'unknown'; word: string } {
  const t = line.trim();
  if (!t) return { kind: 'none' };
  if (o.approval) {
    const m = t.match(/^(y|yes|a|always|n|no)(?:\s+(.*))?$/i);
    if (m) {
      const w = m[1].toLowerCase();
      if (w === 'y' || w === 'yes') return { kind: 'answer', decision: 'allow' };
      if (w === 'a' || w === 'always') return { kind: 'answer', decision: 'always' };
      return { kind: 'answer', decision: 'deny', message: m[2]?.trim() || undefined };
    }
  }
  if (t.startsWith('//')) return { kind: 'send', text: t.slice(1) };
  if (!t.startsWith('/')) return { kind: 'send', text: t };
  const [word, ...rest] = t.slice(1).split(/\s+/);
  const arg = rest.join(' ').trim();
  switch (word.toLowerCase()) {
    case 'now':
      return arg ? { kind: 'send', text: arg, now: true } : { kind: 'help' };
    case 'approve':
    case 'allow':
      return { kind: 'answer', decision: 'allow' };
    case 'always':
      return { kind: 'answer', decision: 'always' };
    case 'deny':
      return { kind: 'answer', decision: 'deny', message: arg || undefined };
    case 'stop':
      return { kind: 'stop' };
    case 'detach':
    case 'quit':
    case 'exit':
      return { kind: 'detach' };
    case 'help':
    case '?':
      return { kind: 'help' };
    default:
      return { kind: 'unknown', word };
  }
}

/** Where a session stands, from its newest events. */
function stateOf(ev: LiveEvent, was: string): string {
  switch (ev.k) {
    case 'waiting':
      return ev.what === 'question' ? 'asks you something' : 'waiting on your approval';
    case 'done':
    case 'ended':
      return 'idle';
    case 'background':
      return `waiting for ${oneLine(ev.text, 80)}`;
    case 'error':
      return 'error';
    case 'attached':
    case 'left':
      return was;
    default:
      return 'working';
  }
}

const norm = (t: string) => t.replace(/\s+/g, ' ').trim();

/**
 * Drops what the transcript and the hooks both report: once the machine sends
 * steps, its one-line tool summaries are left out, and a reply or a message is
 * shown once whichever side tells of it first. The same words said again
 * ("Done.") are another reply, so each side hides only one of the other's.
 */
export class Dedup {
  private rich = false;
  /** What was said lately, and by which side (none: both told of it). */
  private said: { key: string; by?: 'transcript' | 'hooks' | 'any' }[] = [];
  keep(ev: LiveEvent): boolean {
    if (ev.k === 'step' || ev.k === 'out' || ev.k === 'say') this.rich = true;
    if (ev.k === 'tool') return !this.rich;
    // The first viewer is told of the turn so far again, from the transcript.
    if (ev.k === 'attached') for (const s of this.said.slice(Math.max(0, this.said.map((x) => x.key[0]).lastIndexOf('u')))) s.by = 'any';
    if (ev.k === 'say' || ev.k === 'text' || ev.k === 'user') {
      const key = `${ev.k === 'user' || (ev.k === 'say' && ev.who === 'user') ? 'u' : 'a'}:${norm(ev.text)}`;
      const by = ev.k === 'say' ? 'transcript' : 'hooks';
      const told = this.said.find((s) => s.key === key && s.by && s.by !== by);
      if (told) {
        told.by = undefined;
        return false;
      }
      // A new turn: what the one before left unmatched stays that way.
      if (key.startsWith('u:')) for (const s of this.said) if (s.by === 'any') s.by = undefined;
      this.said.push({ key, by });
      if (this.said.length > 20) this.said.shift();
    }
    return true;
  }
}

/**
 * sf's view the way Claude Code's own screen is by default: messages, the
 * agent's reply and whatever needs you in full, and the steps in between
 * (commands, edits, what it said on the way) folded into one line that counts
 * them. Ctrl-O shows every step, as in Claude Code, starting with this turn's.
 * What the agent last said is its reply only if no step follows, so it waits
 * until the turn ends or something else comes.
 */
export class Fold {
  verbose = false;
  /** This turn's steps, for Ctrl-O; and the counts for the line that stands for them. */
  private turn: LiveEvent[] = [];
  private count = { commands: 0, edits: 0, other: 0 };
  private said?: LiveEvent;
  constructor(
    private show: (ev: LiveEvent) => void,
    private fold: (text: string) => void,
  ) {}

  add(ev: LiveEvent): void {
    if (ev.k === 'user' || (ev.k === 'say' && ev.who === 'user')) this.turn = [];
    const step = ev.k === 'step' || ev.k === 'out' || ev.k === 'tool';
    if (step || (ev.k === 'say' && ev.who === 'agent') || ev.k === 'text') {
      // What it said, now that more came after it, was on the way.
      if (this.said) this.folded(this.said);
      this.said = undefined;
    }
    if (step) return this.folded(ev);
    if (ev.k === 'say' && ev.who === 'agent' && !this.verbose) return void (this.said = ev);
    this.flush();
    this.show(ev);
  }

  /** Ctrl-O: every step from now on, this turn's so far first; or folded again. */
  toggle(): void {
    this.verbose = !this.verbose;
    if (this.verbose) for (const ev of this.turn) this.show(ev);
    this.flush();
  }

  private folded(ev: LiveEvent) {
    this.turn.push(ev);
    if (this.turn.length > 200) this.turn.shift();
    if (this.verbose) return this.show(ev);
    if (ev.k === 'out' || (ev.k === 'step' && ev.text.startsWith('…'))) return;
    const n = this.count;
    if (ev.k === 'step' && ev.text.startsWith('$ ')) n.commands++;
    else if (ev.k === 'step' && ev.text.startsWith('edit ')) n.edits++;
    else if (ev.k !== 'say') n.other++;
    const parts = [n.commands && plural(n.commands, 'command'), n.edits && plural(n.edits, 'edit'), n.other && plural(n.other, n.commands || n.edits ? 'other step' : 'step')];
    const now = oneLine(ev.k === 'say' ? `“${ev.text}”` : String(('text' in ev && ev.text) || ''), 80);
    this.fold([parts.filter(Boolean).join(', '), now].filter(Boolean).join(' · '));
  }

  /** Shows what it last said, and starts a new fold line after it. */
  private flush() {
    if (this.said) this.show(this.said);
    this.said = undefined;
    this.count = { commands: 0, edits: 0, other: 0 };
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * While the real screen is open (screen.ts): the same attach lease, so the
 * inbox shows you attached and messages from anyone else wait until you leave.
 */
export function holdWhile(client: RemoteClient, e: Entry): { leave: () => Promise<void> } {
  const viewer = randomUUID();
  const lease = (leave = false) => client.send(e, (ref) => ({ kind: 'attach', viewer, ...(leave ? { leave } : {}), ...ref })).catch(() => undefined);
  void lease();
  const timer = setInterval(() => void lease(), RENEW_MS);
  return {
    leave: async () => {
      clearInterval(timer);
      await lease(true);
    },
  };
}

export async function attach(
  client: RemoteClient,
  conn: Pick<Connection, 'sb' | 'cfg'>,
  e: Entry,
  io: AttachIo,
  o: { pollMs?: number; WebSocket?: WebSocketCtor | null; history?: number; renewMs?: number } = {},
): Promise<void> {
  const t = client.target(e);
  const viewer = randomUUID();
  const dedup = new Dedup();
  const fold = new Fold((ev) => io.show(ev), (text) => io.fold?.(text));
  let state = 'connecting';
  let waiting: Waiting | undefined;
  let live = false;
  const status = () => io.say(`— ${t.machineName} · ${e.agent}/${e.account} · ${state}`);
  const show = (ev: LiveEvent) => {
    waiting = pendingAfter(waiting, ev);
    // Nothing says when a question only the session can answer was answered, so what comes after it does.
    const told = waiting && (requestId(waiting) || isHidden(waiting.request));
    const next = stateOf(told ? waiting! : ev, state);
    if (dedup.keep(ev)) fold.add(ev);
    if (next !== state) {
      state = next;
      if (live) status();
    }
  };
  // In a terminal, the prompt and the line being typed are drawn again after output.
  let redraw = () => {};
  const out = (f: () => void) => {
    f();
    redraw();
  };

  // What Supabase already has: its current turn, or the last few events, with how old that is.
  const recent = await client.recent(t, o.history ?? 30);
  const from = recent.map((x) => x.ev.k).lastIndexOf('user');
  for (const x of recent.slice(Math.max(from, 0))) show(x.ev);
  // A prompt from before all of those may still wait.
  if (!waiting && (await client.waits(t.session))) {
    const asked = await client.waitingOn(t);
    if (asked) show(asked);
  }
  let after = recent.at(-1)?.seq ?? (await client.lastSeq(t));
  if (!recent.length) io.say(`Nothing from ${e.id} through sf in the last day; its steps show once ${t.machineName} answers.`);
  else io.say(`As of ${relativeTime(recent.at(-1)!.ev.at)}, from Supabase.`);

  /** Commands sent from here whose answer from the machine hasn't come yet. */
  const pending = new Map<string, string>();
  let closed = false;
  let wake: (() => void) | undefined;
  // Set by a nudge or a line typed while it was busy looking, so the next wait is skipped.
  let dirty = false;
  const poke = () => {
    dirty = true;
    wake?.();
  };

  const lease = async (what: 'attach' | 'renewal' | 'leave') => {
    // A lease its machine has not taken is of no use once the next is sent (EXPIRY_MS.attach), so it is taken back:
    // a machine that is off finds one command when it wakes, not one for every minute, and those to a teammate's
    // machine don't add up to the most a person may have waiting (sf_team_command).
    for (const [id, was] of pending) {
      if (was !== 'attach' && was !== 'renewal') continue;
      pending.delete(id);
      await client.takeBack(id).catch(() => undefined);
      // The first one's answer says how the session takes messages, so the one in its place is read like it.
      if (was === 'attach' && what === 'renewal') what = 'attach';
    }
    const sent = await client.send(e, (ref) => ({ kind: 'attach', viewer, ...(what === 'leave' ? { leave: true } : {}), ...ref }));
    if (what !== 'leave') pending.set(sent.row.id, what);
  };
  await lease('attach');
  let leased = Date.now();
  io.say(`Attached to ${e.agent}/${e.account} ${e.id} on ${t.machineName}; live once it answers, usually in a second or two. ${ATTACH_HELP}`);

  const send = async (make: Parameters<RemoteClient['send']>[1], what: string) => {
    const sent = await client.send(e, make);
    pending.set(sent.row.id, what);
    poke();
  };

  const run = async (line: string, shown?: Waiting) => {
    const p = parseLine(line, { approval: shown?.what === 'approval' });
    if (p.kind === 'none') return;
    if (p.kind === 'detach') return void rl.close();
    if (p.kind === 'help') return out(() => io.say(ATTACH_HELP));
    if (p.kind === 'unknown') return out(() => io.say(`/${p.word} isn't a command here. ${ATTACH_HELP}`));
    if (p.kind === 'answer') {
      if (!shown) return out(() => io.say(`${e.id} isn't waiting on anything.`));
      if (isHidden(shown.request)) return out(() => io.say(`That machine could not show this request: ${LOG_SAYS_WHY}. Wait for it to show, or interrupt the turn with /stop.`));
      if (!requestId(shown)) return out(() => io.say('Open the session on its machine to answer this request.'));
      const w = await client.waitingOn(t);
      if (!w) return out(() => io.say(`${e.id} isn't waiting on anything.`));
      if (w.request !== shown.request || w.at !== shown.at || w.what !== shown.what || w.text !== shown.text) {
        return out(() => io.say('The request changed. Check the new request before answering.'));
      }
      if (p.decision !== 'deny' && w.what === 'question') return out(() => io.say('It asked a question: type the answer.'));
      return send((ref) => ({ kind: 'answer', request: w.request, decision: p.decision, message: p.message, ...ref }), p.decision === 'deny' ? 'refusal' : 'approval');
    }
    if (p.kind === 'stop') return send((ref) => ({ kind: 'stop', ...ref }), 'stop');
    return send((ref) => ({ kind: 'send', text: p.text, via: viewer, ...(p.now ? { now: true } : {}), ...ref }), p.now ? 'interrupt' : 'message');
  };

  const tty = Boolean(io.output && (io.input as any).isTTY);
  const rl = createInterface({ input: io.input, ...(tty ? { output: io.output, terminal: true, prompt: '› ' } : { terminal: false }) });
  if (tty) {
    // The line being typed stays as it was when output comes.
    redraw = () => rl.prompt(true);
    // Esc interrupts its turn, as in the agent's own terminal.
    io.input.on('keypress', (_s: string, key: { name?: string; ctrl?: boolean } | undefined) => {
      if (key?.ctrl && key.name === 'o' && !closed) return out(() => {
        fold.toggle();
        io.say(fold.verbose ? 'Every step shows now (Ctrl-O folds them).' : 'Steps fold again (Ctrl-O shows them).');
      });
      if (key?.name === 'escape' && !closed) queue = queue.then(() => run('/stop')).catch((err) => out(() => io.say(`Not sent: ${(err as Error).message}`)));
    });
    redraw();
  }
  // One line at a time, in order, so messages arrive as typed.
  let queue = Promise.resolve();
  rl.on('line', (line) => {
    // A previous send can still be in flight while the viewer answers the prompt on screen.
    const shown = waiting;
    queue = queue.then(() => run(line, shown)).catch((err) => out(() => io.say(`Not sent: ${(err as Error).message}`)));
    redraw();
  });
  rl.on('close', () => {
    closed = true;
    poke();
  });

  const patient = <T>(ask: () => Promise<T>) => untilAnswered(ask, { over: () => closed, down: (why) => out(() => io.say(why)) });
  const nudges = await Nudges.open(conn.sb, conn.cfg, `sf-replies:${await conn.sb.userId()}`, { WebSocket: o.WebSocket }).catch(() => undefined);
  if (nudges) nudges.listener = poke;
  try {
    while (!closed) {
      dirty = false;
      if (Date.now() - leased >= (o.renewMs ?? RENEW_MS)) {
        leased = Date.now();
        await lease('renewal').catch((err) => out(() => io.say(`Could not renew the attach: ${(err as Error).message}`)));
      }
      // The machine's answer to each command: refused, or how a terminal session there gets it.
      for (const [id, what] of pending) {
        const r = await patient(() => client.result(id));
        if (!r) continue;
        pending.delete(id);
        const leasing = what === 'attach' || what === 'renewal';
        const noun = leasing ? 'attach' : what;
        if (r.status !== 'done') {
          const why = r.status === 'expired' ? `got the ${noun} too late` : `refused the ${noun}`;
          out(() => io.say(`${t.machineName} ${why}: ${r.message}${leasing ? '. You see what Supabase has, a little later than live.' : ''}`));
        } else if (leasing) {
          if (!live) {
            live = true;
            out(() => status());
          }
          const note = r.message.replace(/^attached:?\s*/, '');
          if (note && what === 'attach') out(() => io.say(note.charAt(0).toUpperCase() + note.slice(1) + '.'));
        } else if (/^(delivered|queued|held): /.test(r.message)) out(() => io.say(r.message.replace(/^\w+: /, '')));
      }
      for (const { seq, ev } of await patient(() => client.events(t, after))) {
        after = seq;
        out(() => show(ev));
      }
      if (closed) break;
      if (dirty) continue;
      const ms = nudges?.live ? (pending.size ? 2000 : SAFETY_MS) : (o.pollMs ?? POLL_MS);
      await new Promise<void>((ok) => {
        const timer = setTimeout(ok, Math.min(ms, Math.max(0, (o.renewMs ?? RENEW_MS) - (Date.now() - leased))));
        // A nudge, or a line typed, ends the wait early.
        wake = () => {
          clearTimeout(timer);
          ok();
        };
      });
      wake = undefined;
    }
    await queue;
  } catch (err) {
    if (!closed) throw err; // left while Supabase was out of reach
  } finally {
    nudges?.close();
    // Lets the machine stop following and pass on what it held; it would after the lease anyway.
    await lease('leave').catch(() => undefined);
  }
}
