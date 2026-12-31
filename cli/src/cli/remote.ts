/**
 * Working with running sessions on any machine: queuing a command, saying
 * how soon it should arrive, following a session for --wait, and printing
 * what came back (sf send, new --on, approve, deny, stop, replies).
 */
import type { Entry } from '../catalog.js';
import type { AgentName } from '../model.js';
import { bold, cyan, dim, green, red, yellow } from '../render.js';
import { oneLine as oneLineCut, relativeTime, stripControl as safe } from '../util.js';
import { connect, type Connection } from '../sync/connect.js';
import { isOnline } from '../sync/check.js';
import { busyReasons, describeLoad, fetchLoads, loadJson, measureLoad, suggestInstead, type MachineLoad } from '../load.js';
import type { RemoteClient, Sent } from '../remote/client.js';
import type { TrustedMachine } from '../remote/device.js';
import { isHidden, requestId, type LiveEvent, type Started } from '../remote/protocol.js';
import { loadLocalStates } from '../remote/states.js';
import { answered, chatId, expectReply, FINISHED, forget, record, remember, replies, replyText, type Expect, type Reply, type ReplyState, type SentRecord } from '../remote/replies.js';
import { type Flags, requireConnection, printJson, confirm } from './common.js';

// A new session has only an agent and a machine until its first reply.
type Starting = Pick<Entry, 'agent' | 'machine'>;
type Target = Starting & Partial<Pick<Entry, 'id' | 'account' | 'cwd'>>;

export function printEvent(e: Pick<Target, 'id' | 'agent'>, ev: LiveEvent) {
  const t = 'text' in ev && ev.text ? safe(ev.text) : '';
  switch (ev.k) {
    case 'user':
      return void process.stdout.write(green('▶ you') + '  ' + dim(t) + '\n');
    case 'text':
      return void process.stdout.write(cyan('◀ ' + e.agent) + '\n' + t + '\n');
    case 'tool':
      return void process.stdout.write(yellow('  ⚙ ' + t) + '\n');
    case 'waiting':
      process.stdout.write(bold(yellow(`? ${ev.what === 'question' ? 'asks' : 'wants to run'}: `)) + t + '\n');
      // note-: only the session itself can answer (an MCP server asking in a Claude background session); its text says how.
      if (ev.request.startsWith('note-')) return;
      // An agent passes on its user's answer, to the question it showed them; any other message of its own is no answer.
      if (ev.what === 'question' && chatId()) return void process.stdout.write(dim(`  its user answers it; pass their answer on with: sf send ${e.id} "their answer" --request ${requestId(ev)}\n`));
      return void process.stdout.write(
        dim(ev.what === 'question' ? `  answer with: sf send ${e.id} "your answer"\n` : `  sf approve ${e.id} [--always]   or   sf deny ${e.id} ["why"]\n`),
      );
    case 'answered':
      return void process.stdout.write(dim(`  ${t}`) + '\n');
    case 'done':
      return void process.stdout.write(dim(ev.text === 'stopped' ? '■ stopped' : '✓ turn finished') + '\n');
    case 'background':
      return void process.stdout.write(dim(`… turn finished; it goes on when this ends: ${oneLineCut(t, 120)}`) + '\n');
    case 'error':
      return void process.stdout.write(`✗ ${t}\n`);
    case 'ended':
      return void process.stdout.write(dim(t || '(session closed)') + '\n');
    case 'step': {
      process.stdout.write(yellow('  ⚙ ' + t) + '\n');
      if (!ev.detail) return;
      // A diff's lines in colour; anything else (a long command, a plan) as it is.
      const lines = safe(ev.detail).split('\n').map((l) => (l.startsWith('+') ? green(l) : l.startsWith('-') ? red(l) : dim(l)));
      return void process.stdout.write(lines.map((l) => '    ' + l).join('\n') + '\n');
    }
    case 'out':
      return void process.stdout.write(t.split('\n').map((l) => '    ' + (ev.error ? red(l) : dim(l))).join('\n') + '\n');
    case 'say':
      return void process.stdout.write(ev.who === 'user' ? green('▶ you') + '  ' + dim(t) + '\n' : cyan('◀ ' + e.agent) + '\n' + t + '\n');
    case 'attached':
      return void process.stdout.write(dim(`● attached from ${t}`) + '\n');
    case 'left':
      return void process.stdout.write(dim(`○ ${t} left`) + '\n');
  }
}

/** Returns at once (like every remote command), or with --wait shows the answer when it comes. */
export async function queuedFollow(client: RemoteClient, conn: Connection, command: string, v: Flags, next: string) {
  if (v.waitMs) {
    const list = await replies(client, conn, { waitMs: v.waitMs, only: [command] });
    return printReplies(list, v.json);
  }
  const expect = pickup(client, client.machine(v.on!), '15 minutes');
  if (v.json) return printJson({ message: command, machine: v.on, state: 'sent', expect });
  process.stdout.write(dim(`${expect.text} ${next}\n`));
}

/** How soon a machine picks up a command, from its last heartbeat; `lasts` is how long the command does. */
export function pickup(client: RemoteClient, m: Pick<TrustedMachine, 'id' | 'name'>, lasts: string) {
  // This machine is the one asking, so it is on.
  const here = m.id === client.self;
  const seen = here ? undefined : client.lastSeen(m.id);
  // A provider here takes commands itself, the moment they are there.
  if (process.env.SF_LOCAL) return { pickupSeconds: 1, text: 'It is picked up at once.' };
  return seen && !isOnline(seen)
    ? { pickupSeconds: null, text: `${safe(m.name)} is offline (last seen ${relativeTime(seen)}), so this waits until it is back (kept for ${lasts}).` }
    : { pickupSeconds: 60, text: `${here ? 'This machine' : safe(m.name)} should answer within seconds (about a minute if live updates don't reach it).` };
}

/**
 * sf new --on a busy machine: says so, with the machines that have room, and
 * starts nothing (-y starts it anyway). Exits 3 so a program can tell it from a failure.
 */
export function busyStop(agent: AgentName, target: MachineLoad, suggest: MachineLoad[], v: Flags) {
  process.exitCode = 3;
  const top = suggest.slice(0, 3);
  const next = top.length ? `sf new ${agent} --on ${top[0].name} --dir <folder there> "prompt"` : undefined;
  if (v.json) {
    const out = { state: 'busy', machine: target.name, load: loadJson(target), suggest: top.map(loadJson), anyway: `add -y to start on ${target.name} anyway`, next };
    return printJson(out);
  }
  process.stdout.write(yellow(`${target.name} is busy (${describeLoad(target)}), so nothing was started.`) + '\n');
  if (top.length) process.stdout.write(`Less busy: ${top.map((x) => `${x.name} (${describeLoad(x)})`).join('; ')}.\n`);
  else process.stdout.write('No other machine that takes commands has room right now (sf machines shows them all).\n');
  process.stdout.write(`Start it there anyway with -y${next ? `, or elsewhere: ${next}` : ''}.\n`);
}

/**
 * sf new here: when this machine is busy, says so and names machines with
 * room (one quick request, skipped when not signed in), then asks whether to
 * start here anyway. Without a terminal to ask in, it starts.
 */
export async function roomHere(agent: AgentName): Promise<boolean> {
  const now = measureLoad();
  const here = { cpus: now.cpus, load1: now.load1, memFreePct: now.mem_free_pct };
  if (!busyReasons(here).length) return true;
  const me = { ...here, activeSessions: 0 } as MachineLoad;
  process.stderr.write(yellow(`This machine is busy (${describeLoad(me)}).`) + '\n');
  const conn = connect();
  if (conn) {
    const loads = await Promise.race([fetchLoads(conn.api, conn.keys, conn.cfg.machineId), new Promise<undefined>((r) => (setTimeout(r, 3000) as unknown as NodeJS.Timeout).unref())]).catch(() => undefined);
    const top = loads ? suggestInstead(loads, conn.cfg.machineId).slice(0, 3) : [];
    if (top.length) process.stderr.write(`Less busy: ${top.map((x) => `${x.name} (${describeLoad(x)})`).join('; ')}. Start there: sf new ${agent} --on ${top[0].name} --dir <folder there> "prompt"\n`);
  }
  return confirm('Start here anyway?', true);
}

export async function remoteFor(conn = requireConnection()): Promise<RemoteClient> {
  return (await import('../remote/client.js')).remoteClient(conn);
}

/** Prints how a turn stands, as JSON for an agent that drives sf. */
function report(e: Target, outcome: ReplyState, events: LiveEvent[], extra: Record<string, unknown> = {}) {
  if (outcome === 'rejected' || outcome === 'error') process.exitCode = 1;
  const text = safe(replyText(events));
  const w = events.at(-1);
  const out = { id: e.id, machine: e.machine, agent: e.agent, account: e.account, cwd: e.cwd, state: outcome, text, waiting: w?.k === 'waiting' ? { what: w.what, text: safe(w.text), request: requestId(w) } : undefined, ...extra };
  printJson(out);
}

/** What to expect when sending to a session now, from what is known about it and its machine. */
function expectFor(client: RemoteClient, e: Entry, now?: boolean): Expect {
  const t = client.target(e);
  const local = t.machine === client.self ? loadLocalStates()[t.session] : undefined;
  const seen = client.lastSeen(t.machine);
  return expectReply({
    machineName: t.machineName,
    online: t.machine === client.self ? true : seen ? isOnline(seen) : undefined,
    lastSeen: seen,
    state: local?.state ?? e.state,
    stateAt: local?.at ?? e.stateAt,
    updatedAt: e.updatedAt,
    now,
  });
}

/**
 * After a command is queued: returns at once (the default), remembering it
 * for sf replies; or, with --wait, follows it for that long.
 */
export async function dispatch(client: RemoteClient, e: Entry | Starting, sent: Sent, kind: SentRecord['kind'], v: Flags, started?: (s: Started) => Entry) {
  const session = 'id' in e ? e : undefined;
  const rec = record(sent, kind, e);
  // --now ends whatever the session waited on. A plain message answers only a question, and only a person's does.
  if (sent.session && (kind === 'answer' || (kind === 'send' && v.now))) answered(sent.session);
  else if (sent.session && kind === 'send' && !chatId()) answered(sent.session, 'question');
  remember(rec);
  if (v.waitMs) {
    const { outcome, last } = await follow(client, e, sent, v, started);
    if (last?.k === 'waiting' && isHidden(last.request)) {
      // The host retries this prompt. Keep watching for it in sf replies.
      remember({ ...rec, shown: { state: 'waiting', at: new Date().toISOString(), hidden: true, what: last.what } });
    } else if (outcome !== 'running' && outcome !== 'queued') forget(rec.command);
    return;
  }
  // A message waits on what its session is doing too; anything else on its machine alone, for as long as it is kept.
  const expect = kind === 'send' && session ? expectFor(client, session, v.now)
    : pickup(client, { id: sent.row.target_machine, name: sent.machineName }, kind === 'start' ? 'a day' : '15 minutes');
  if (v.json) return report(e, 'sent', [], { message: rec.command, expect });
  process.stdout.write(dim(expect.text) + '\n');
  process.stdout.write(dim(`The reply: sf replies --wait 10${session ? `   (or see it live: sf attach ${session.id})` : ''}\n`));
}

export function printReplies(list: Reply[], json?: boolean) {
  for (const r of list) if (r.fresh && (r.state === 'rejected' || r.state === 'error')) process.exitCode = 1;
  const idOf = ({ rec }: Reply) => rec.kind === 'start' ? rec.session : rec.id;
  if (json) {
    const out = list.map((r) => ({
      message: r.rec.command,
      id: idOf(r),
      machine: r.rec.machineName,
      agent: r.rec.agent,
      account: r.rec.account,
      cwd: r.rec.cwd,
      kind: r.rec.kind,
      sentAt: r.rec.at,
      state: r.state,
      // False: this chat has seen it (kept an hour, so reading it twice loses nothing).
      new: r.fresh,
      text: safe(r.text),
      note: r.note && safe(r.note),
      waiting: r.waiting && { ...r.waiting, text: safe(r.waiting.text) },
      login: r.login && { url: safe(r.login.url), code: r.login.code && safe(r.login.code), paste: r.login.paste, expiresAt: r.login.expiresAt },
    }));
    return printJson(out);
  }
  if (!list.length) return void process.stdout.write(`Nothing sent from ${chatId() ? 'this chat' : 'here'} is waiting for a reply.\n`);
  for (const r of list) {
    const id = idOf(r) ?? '?';
    const head = `${cyan(id)} ${r.rec.agent ?? ''}${r.rec.account ? `/${r.rec.account}` : ''} on ${r.rec.machineName}, sent ${relativeTime(r.rec.at)}: `;
    const e = { id, agent: r.rec.agent ?? 'claude' };
    if (FINISHED.has(r.state) && !r.fresh && r.rec.kind !== 'login') {
      process.stdout.write(dim(`${head}${r.state}, shown before: ${oneLineCut(safe(r.text), 80)}`) + '\n');
      continue;
    }
    if (r.rec.kind === 'login' || r.rec.kind === 'login-code' || r.rec.kind === 'account' || r.rec.kind === 'upgrade' || r.rec.kind === 'team') {
      const what = r.rec.kind === 'upgrade' ? 'sf update' : r.rec.kind === 'team' ? "teammates' commands" : r.rec.kind === 'login' ? 'sign-in' : r.rec.kind === 'account' ? 'account' : 'sign-in code';
      const who = r.rec.kind === 'upgrade' || r.rec.kind === 'team' ? '' : `${r.rec.agent ?? ''}${r.rec.account ? `/${r.rec.account}` : ''} `;
      const head2 = `${who}${what} on ${r.rec.machineName}, sent ${relativeTime(r.rec.at)}: `;
      const line = `${r.state === 'waiting' ? 'your turn' : r.state}${r.text ? `: ${safe(r.text)}` : ''}`;
      process.stdout.write((FINISHED.has(r.state) ? bold(head2 + line) : head2 + dim(line)) + '\n');
      continue;
    }
    switch (r.state) {
      case 'done':
      case 'waiting':
      case 'error':
        process.stdout.write(bold(head + r.state) + '\n');
        r.events.filter((ev) => ev.k !== 'user' && ev.k !== 'tool').forEach((ev) => printEvent(e, ev));
        break;
      default:
        process.stdout.write(head + dim(`${r.state}${r.text || r.note ? `: ${safe(r.note ?? r.text)}` : ''}`) + '\n');
    }
  }
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Follows a command to its reply. With --wait it also sits out a machine that only looks every few minutes. */
async function follow(
  client: RemoteClient,
  about: Target,
  sent: Parameters<RemoteClient['follow']>[0],
  v: Flags,
  started?: (s: Started) => Entry,
) {
  let e = about;
  const events: LiveEvent[] = [];
  const ms = v.waitMs;
  const outcome = await client.follow(
    sent,
    (ev) => {
      events.push(ev);
      if (!v.json) printEvent(e, ev);
    },
    {
      queuedNoticeMs: ms,
      maxMs: ms,
      onNote: (text) => {
        if (!v.json) process.stdout.write(dim(`${capital(safe(text))}.\n`));
      },
      onStarted: (s) => {
        const entry = started!(s);
        e = entry;
        if (!v.json) process.stdout.write(dim(`Started ${e.agent}/${e.account} ${e.id} on ${e.machine} in ${safe(s.cwd)}.\n`));
        return entry.remoteId!;
      },
    },
  );
  if (v.json) report(e, outcome, events);
  else if (outcome === 'running') process.stdout.write(dim(`Still working. Look again: sf status ${e.id}, or sf replies --wait 10\n`));
  else if (outcome === 'rejected' || outcome === 'error') process.exitCode = 1;
  return { outcome, last: events.at(-1) };
}
