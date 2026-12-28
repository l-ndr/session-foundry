import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { AgentName } from '../model.js';
import { isOnline } from '../sync/check.js';
import type { Connection } from '../sync/connect.js';
import { ACTIVE_WITHIN_MS } from '../sync/progress.js';
import { untilAnswered } from '../sync/supabase.js';
import { cloudId, LOG_SAYS_WHY, makeStateDir, relativeTime, sfStateDir, writeJson } from '../util.js';
import type { Outcome, RemoteClient, Seen, Sent } from './client.js';
import { isHidden, pendingAfter, requestId, type LiveEvent, type LoginStarted, type Started, type UpgradeStarted, type Waiting } from './protocol.js';
import { Nudges, type WebSocketCtor } from './realtime.js';

/**
 * sf send (and approve, deny, new --on, stop) return as soon as the command is
 * queued; the reply comes later. Each command sent from here is remembered in
 * the state folder (sent/<command id>.json: ids and names, no text). sf replies
 * shows them; with --wait it waits for the next one, woken by Supabase Realtime
 * (see realtime.ts), and only listens while it runs.
 *
 * Each chat has its own list (chatId), so two chats on one machine never take
 * each other's replies. An outcome stays listed for an hour after it was first
 * shown, marked as seen, so asking twice, or an answer lost on the way, loses
 * nothing.
 */

/**
 * Which chat this runs in: the session of the agent that runs sf (Claude Code
 * and Codex name it to the commands they run), or SF_CHAT, which sf mcp gives
 * the commands it runs. None at a terminal: all terminals here share a list.
 */
export function chatId(): string | undefined {
  return process.env.SF_CHAT || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID || undefined;
}

export interface SentRecord {
  /** sf_commands.id */
  command: string;
  kind: 'send' | 'answer' | 'start' | 'stop' | 'login' | 'login-code' | 'account' | 'upgrade' | 'team';
  /** The target machine's id and name. */
  target: string;
  machineName: string;
  /** The cloud session id; for a start, known once the target reports it. */
  session?: string;
  /** Live events up to this seq were there before the command. */
  after: number;
  at: string;
  /** How the session is listed, for the answer. */
  id?: string;
  agent?: AgentName;
  account?: string;
  cwd?: string;
  /** A sign-in: what the target answered. */
  login?: LoginStarted;
  /** The chat it was sent from (chatId). */
  chat?: string;
  /** The last outcome shown, and when. A sign-in has two: its link, then how it ended. */
  shown?: { state: ReplyState; at: string; request?: string; what?: Waiting['what'] | 'login'; hidden?: boolean };
}

/** Where a command stands. `sent` never comes back from a look; it is what sf send itself reports. */
export type ReplyState = Outcome | 'sent';

export interface Reply {
  rec: SentRecord;
  state: ReplyState;
  /** The reply, or why there is none. */
  text: string;
  waiting?: { what: Waiting['what'] | 'login'; text: string; request?: string };
  /** Finished, and not shown to this chat before. */
  fresh?: boolean;
  /** A note from the target on how the message gets there (a session open in a terminal). */
  note?: string;
  events: LiveEvent[];
  /** A sign-in's link and code, while it waits for the person. */
  login?: LoginStarted;
}

/** What the person does to finish a sign-in started on another machine. */
function loginSteps(l: LoginStarted, machineName: string): string {
  const mins = Math.max(1, Math.round((Date.parse(l.expiresAt) - Date.now()) / 60_000));
  const who = `${l.agent}/${l.account} on ${machineName}`;
  if (l.paste) {
    return (
      `To sign in ${who}: open ${l.url} on any device and sign in with the account it should use. ` +
      `The page then shows a code; send it with: sf accounts login ${l.agent} ${l.account} --on ${machineName} --code ` +
      `(it asks for the code, or reads it from stdin). Within ${mins} minutes.`
    );
  }
  return `To sign in ${who}: open ${l.url} on any device, sign in with the account it should use, and enter the code ${l.code}. ${machineName} finishes by itself; sf replies shows when. Within ${mins} minutes.`;
}

/** States after which nothing more comes for that command. */
export const FINISHED: ReadonlySet<ReplyState> = new Set(['done', 'waiting', 'error', 'rejected']);
/** An update that hasn't said how it went in this long never will: it may wait a day (EXPIRY_MS), then takes minutes. */
const UPGRADE_GIVE_UP_MS = 26 * 3600_000;
/** Without Realtime, how often --wait looks. */
export const POLL_MS = 5000;
/** With Realtime, it still looks this often, in case a nudge was lost. */
const SAFETY_MS = 60_000;
/** A command nobody picked up in this long has expired on the target (EXPIRY_MS.send) and is dropped. */
const FORGET_MS = 25 * 3600_000;
/** An outcome is listed this long after it was first shown. */
const KEEP_SHOWN_MS = 3600_000;
/** A chat that never came back for its replies: its records go after this long. */
const ABANDONED_MS = 7 * 86_400_000;

const sentDir = () => path.join(sfStateDir(), 'sent');
const sentFile = (command: string) => path.join(sentDir(), `${command.replace(/[^A-Za-z0-9-]/g, '')}.json`);

export function remember(rec: SentRecord) {
  rec.chat ??= chatId();
  makeStateDir();
  mkdirSync(sentDir(), { recursive: true, mode: 0o700 });
  writeJson(sentFile(rec.command), rec);
}

/** A record for a command just sent. */
export function record(sent: Sent, kind: SentRecord['kind'], about: { id?: string; agent?: AgentName; account?: string; cwd?: string }): SentRecord {
  return {
    command: sent.row.id,
    kind,
    target: sent.row.target_machine,
    machineName: sent.machineName,
    session: sent.session,
    after: sent.after,
    at: new Date().toISOString(),
    id: about.id || undefined,
    agent: about.agent,
    account: about.account,
    cwd: about.cwd,
  };
}

export function forget(command: string) {
  rmSync(sentFile(command), { force: true });
}

/** A sign-in still has its end to come, and a hidden prompt can become readable. */
const settled = (r: SentRecord) => r.shown !== undefined && !((r.kind === 'login' || r.shown.hidden) && r.shown.state === 'waiting');

/**
 * The user answered what a session waited on, from this chat: the command that
 * brought the question up is over, and the answer's own record has what follows.
 */
export function answered(session: string, only?: Waiting['what']) {
  for (const r of pendingSent()) {
    if (r.session !== session || r.shown?.state !== 'waiting') continue;
    if (!only || r.shown.what === only) forget(r.command);
  }
}

/** Commands from this chat that are unfinished or whose outcome it saw in the last hour. */
export function pendingSent(): SentRecord[] {
  let names: string[] = [];
  try {
    names = readdirSync(sentDir()).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out: SentRecord[] = [];
  for (const n of names) {
    try {
      const r = JSON.parse(readFileSync(path.join(sentDir(), n), 'utf8')) as SentRecord;
      const old = (t: string, ms: number) => Date.now() - Date.parse(t) > ms;
      if (old(r.at, ABANDONED_MS) || (settled(r) && old(r.shown!.at, KEEP_SHOWN_MS))) forget(r.command);
      else if (r.chat === chatId()) out.push(r);
    } catch {
      rmSync(path.join(sentDir(), n), { force: true });
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** A message sees only its own turn. An approval, which goes on with a turn that
 * runs already, follows the session from the sequence recorded before it. */
export const forCommand = (event: LiveEvent, command?: string) =>
  !command || event.commands?.includes(command) || (event.k === 'ended' && !event.commands?.length);

// A delayed poll can see an approval and its answer together, or a
// replacement request after a restart. Show only what is still waiting.
export function turnEvents(batch: LiveEvent[]): LiveEvent[] {
  const events: LiveEvent[] = [];
  let waiting: Waiting | undefined;
  for (const ev of batch) {
    waiting = pendingAfter(waiting, ev);
    if (ev.k === 'waiting') continue;
    events.push(ev);
    if (ev.k === 'done' || ev.k === 'ended' || ev.k === 'error') return events;
  }
  if (waiting) events.push(waiting);
  return events;
}

export function replyText(events: LiveEvent[]): string {
  return events.flatMap((ev) => {
    if (ev.k === 'text' || ev.k === 'error') return [ev.text];
    if (ev.k === 'ended' && ev.text) return [ev.text];
    return [];
  }).join('\n\n');
}

/** A command and what was already read of the events after it, so each look asks only for what came since. */
type Watch = { rec: SentRecord; seen: Seen[] };

async function eventsOf(client: RemoteClient, w: Watch): Promise<LiveEvent[]> {
  // Read from the machine the command went to: a teammate's session shows only what that machine sealed for this one.
  if (w.rec.session) w.seen.push(...(await client.events({ session: w.rec.session, machine: w.rec.target }, w.seen.at(-1)?.seq ?? w.rec.after)));
  return w.seen.map((x) => x.ev);
}

/** Where one command stands now: one request for its answer, one for the session's new events. */
async function look(client: RemoteClient, w: Watch): Promise<Reply> {
  const { rec } = w;
  const r = await client.result(rec.command);
  if (!r) {
    if (Date.now() - Date.parse(rec.at) > FORGET_MS) return { rec, state: 'rejected', text: `${rec.machineName} never picked it up, and it has expired`, events: [] };
    const seen = client.lastSeen(rec.target);
    const text = seen && !isOnline(seen) ? `${rec.machineName} looks offline (last seen ${relativeTime(seen)}); it gets it when it is back` : `${rec.machineName} hasn't picked it up yet`;
    return { rec, state: 'queued', text: `${text} (to take it back: sf unsend ${rec.command})`, events: [] };
  }
  if (r.status !== 'done') return { rec, state: 'rejected', text: `${rec.machineName} ${r.status === 'expired' ? 'got it too late' : 'refused'}: ${r.message}`, events: [] };
  if (rec.kind === 'login') return lookLogin(client, w, r.message);
  if (rec.kind === 'login-code' || rec.kind === 'account' || rec.kind === 'team') return { rec, state: 'done', text: r.message, events: [] };
  if (rec.kind === 'upgrade') return lookUpgrade(client, w, r.message);
  let note: string | undefined;
  if (rec.kind === 'start' && !rec.session) {
    const s = JSON.parse(r.message) as Started;
    rec.account = s.account;
    rec.cwd = s.cwd;
    rec.session = cloudId(rec.target, rec.agent!, s.account, s.nativeId);
    remember(rec);
  } else if (/^(delivered|queued|held): /.test(r.message)) note = r.message.replace(/^\w+: /, '');
  if (rec.kind === 'stop') return { rec, state: 'done', text: r.message, events: [] };
  const all = (await eventsOf(client, w)).filter((ev) => forCommand(ev, rec.kind === 'send' ? rec.command : undefined));
  // From the session's own record of this message, when it made one: what came before belongs to the turn it followed.
  const from = rec.kind === 'send' ? all.findIndex((ev) => ev.k === 'user') : -1;
  // Held: someone is attached to the session, and it goes on when they leave.
  const queued = /^(queued|held): /.test(r.message);
  const events = turnEvents(from >= 0 ? all.slice(from) : all);
  const last = events.at(-1);
  const state = last?.k === 'done' || last?.k === 'ended' ? 'done'
    : last?.k === 'waiting' || last?.k === 'error' ? last.k
    : queued && from < 0 ? 'queued' : 'running';
  const text = replyText(events);
  return { rec, state, text, note, events, waiting: last?.k === 'waiting' ? { what: last.what, text: last.text, request: requestId(last) } : undefined };
}

/** How a sign-in or an update ended, once it has. */
function ending(rec: SentRecord, events: LiveEvent[]): Reply | undefined {
  const end = events.find((ev) => ev.k === 'done' || ev.k === 'error');
  return end && { rec, state: end.k === 'done' ? 'done' : 'error', text: (end as { text?: string }).text ?? '', events: [end] };
}

/**
 * A sign-in: first its link (as 'waiting' on the person), then how
 * it ended, posted by the target as a live event on the sign-in's own id.
 */
async function lookLogin(client: RemoteClient, w: Watch, message: string): Promise<Reply> {
  const { rec } = w;
  if (!rec.login) {
    rec.login = JSON.parse(message) as LoginStarted;
    rec.session = rec.login.login;
    rec.account = rec.login.account;
    remember(rec);
  }
  const l = rec.login;
  const end = ending(rec, await eventsOf(client, w));
  if (end) return end;
  if (Date.now() > Date.parse(l.expiresAt) + 120_000) return { rec, state: 'error', text: `the sign-in on ${rec.machineName} was not finished in time; start it again`, events: [] };
  return { rec, state: 'waiting', text: loginSteps(l, rec.machineName), waiting: { what: 'login', text: loginSteps(l, rec.machineName) }, events: [], login: l };
}

/** An update: taken at once, then how it went, posted by the target as a live event on the update's own id. */
async function lookUpgrade(client: RemoteClient, w: Watch, message: string): Promise<Reply> {
  const { rec } = w;
  if (!rec.session) {
    rec.session = (JSON.parse(message) as UpgradeStarted).upgrade;
    remember(rec);
  }
  const end = ending(rec, await eventsOf(client, w));
  if (end) return end;
  if (Date.now() - Date.parse(rec.at) > UPGRADE_GIVE_UP_MS) return { rec, state: 'error', text: `${rec.machineName} took the update but never said how it went; ${LOG_SAYS_WHY}`, events: [] };
  return { rec, state: 'running', text: 'updating sf (npm, the build and the native program take a few minutes)', events: [] };
}

/**
 * Where everything sent from this chat stands. With waitMs, waits (on Realtime
 * where it can) until one finishes that wasn't shown before, none is left to
 * wait for, or the time is up.
 */
export async function replies(
  client: RemoteClient,
  conn: Pick<Connection, 'sb' | 'cfg'>,
  o: { waitMs?: number; pollMs?: number; WebSocket?: WebSocketCtor | null; log?: (s: string) => void; only?: string[] } = {},
): Promise<Reply[]> {
  let pending = pendingSent().filter((r) => !o.only || o.only.includes(r.command));
  if (!pending.length) return [];
  const end = Date.now() + (o.waitMs ?? 0);
  let nudges: Nudges | undefined;
  let tried = false;
  const known = new Map<string, Reply>();
  const seen = new Map<string, Seen[]>();
  const watch = (rec: SentRecord): Watch => {
    const events = seen.get(rec.command) ?? [];
    seen.set(rec.command, events);
    return { rec, seen: events };
  };
  let due: SentRecord[] = pending;
  try {
    for (;;) {
      for (const r of await Promise.all(due.map((rec) => untilAnswered(() => look(client, watch(rec)), { end, down: o.log })))) known.set(r.rec.command, r);
      const all = pending.map((rec) => known.get(rec.command)!);
      for (const r of all) {
        const shown = r.rec.shown;
        r.fresh = FINISHED.has(r.state) && (shown?.state !== r.state || shown?.request !== r.waiting?.request);
      }
      const fresh = all.filter((r) => r.fresh);
      if (fresh.length || pending.every(settled) || Date.now() >= end) {
        for (const r of fresh) {
          const last = r.events.at(-1);
          const hidden = last?.k === 'waiting' && isHidden(last.request);
          const shown = { state: r.state, at: new Date().toISOString(), request: r.waiting?.request, what: r.waiting?.what, ...(hidden && { hidden }) };
          remember({ ...r.rec, shown });
        }
        return all;
      }
      if (!tried) {
        tried = true;
        nudges = await Nudges.open(conn.sb, conn.cfg, `sf-replies:${await conn.sb.userId()}`, { WebSocket: o.WebSocket, log: o.log }).catch(() => undefined);
        // Anything that happened while joining.
        due = pending;
        continue;
      }
      const left = end - Date.now();
      if (nudges?.live) {
        const ids = await nudges.next(Math.min(left, SAFETY_MS));
        // A nudge names a session or a command; look again only at those, or at all after a quiet minute.
        due = ids && !ids.has('') ? pending.filter((r) => ids.has(r.command) || (r.session !== undefined && ids.has(r.session))) : pending;
      } else {
        await new Promise((ok) => setTimeout(ok, Math.min(left, o.pollMs ?? POLL_MS)));
        due = pending;
      }
      pending = pendingSent().filter((r) => known.has(r.command) || !o.only || o.only.includes(r.command));
      due = due.filter((r) => pending.some((p) => p.command === r.command));
      for (const p of pending) if (!known.has(p.command)) due.push(p);
    }
  } finally {
    nudges?.close();
  }
}

/** What to expect after sending to a session: how soon it has the message, and whether a turn is in the way. */
export interface Expect {
  /** Rough seconds until the session has the message; null while its machine is offline. */
  pickupSeconds: number | null;
  /** In a turn at last report, so a message waits for its current step (or --now interrupts). */
  busy: boolean;
  /** One sentence for a person. */
  text: string;
}

/** A session that waits on you, by a report older than this, may not any more. */
const STATE_FRESH_MS = 30 * 60_000;
/** Something happened there this recently, so its machine is listening (Realtime, or a hosted session's quick polling). */
const ACTIVE_MS = 10 * 60_000;

export function expectReply(
  o: { machineName?: string; online?: boolean; lastSeen?: string; state?: string; stateAt?: string; updatedAt?: string; now?: boolean },
  at = Date.now(),
): Expect {
  const where = o.machineName ?? 'its machine';
  if (o.online === false) {
    return { pickupSeconds: null, busy: false, text: `${where} is offline${o.lastSeen ? ` (last seen ${relativeTime(o.lastSeen)})` : ''}, so the message waits until it is back (kept for 24 hours).` };
  }
  const age = (t?: string) => (t ? at - Date.parse(t) : Infinity);
  const fresh = age(o.stateAt) < STATE_FRESH_MS;
  // A long command writes nothing while it runs, so a turn counts for as long as it does everywhere else.
  const busy = o.state === 'running' && age(o.stateAt) < ACTIVE_WITHIN_MS;
  const active = age(o.stateAt) < ACTIVE_MS || age(o.updatedAt) < ACTIVE_MS;
  const pickupSeconds = active ? 10 : 60;
  // Every machine waits on Realtime, idle or not; a minute only where that can't reach it (Realtime off).
  const pickup = active ? 'within seconds' : 'within seconds (about a minute if Realtime doesn\'t reach it)';
  let then: string;
  if (fresh && o.state === 'waiting') then = 'It is waiting on an approval or a question: its user answers a question (sf send --request passes their answer on; any other message is read after it), sf approve or sf deny an approval.';
  else if (busy && o.now) then = 'It is in the middle of a turn; --now stops it before its next step (a command already running finishes first), so a reply usually follows within a minute or two.';
  else if (busy) then = 'It is in the middle of a turn, so it reads the message after its current step or when the turn ends, which can take many minutes; sf send --now interrupts it.';
  else then = 'A short answer then usually takes under a minute; a bigger task, as long as the work takes.';
  return { pickupSeconds, busy, text: `It should have the message ${pickup}. ${then}` };
}
