import { appendFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentName } from '../model.js';
import { alive, sfStateDir, writeJson } from '../util.js';
import type { Author, LiveEvent } from './protocol.js';

/**
 * Messages for sessions that are open in a terminal, which sf doesn't host
 * and so can't type into. The agent's own hooks (cli/src/hooks.ts) carry them in:
 * after each tool call, at the end of a turn, and (Claude only) by waking an
 * idle session. The daemon and the hooks only meet in three small folders in
 * sf's state folder, so the hooks need no keys and no network:
 *
 *   terminals/<key>       a session open in a terminal; its date says it is alive, its text where it stands
 *   inbox/<key>           messages for it, one JSON line each, written by the daemon
 *   outbox/<key>.<n>      what to tell the sender (the message arrived, the reply), written by the hooks
 *
 * cli/native/src/check.rs looks at the same folders to decide when to look for
 * commands (look_is_due: every minute while a session's hooks ran in the last
 * 10 minutes); keep them in step.
 */

/**
 * Older than this, a terminal file is left over from a crash, and the session
 * is treated as closed. A Claude session's waiting hook touches it every
 * minute while the session is open; Codex has no such hook, so an idle Codex
 * session looks the same for a day. A Claude session can outlive its waiting
 * hook, so before sf resumes one it asks Claude Code (stillOpen in service.ts).
 */
const TERMINAL_GONE_MS = { claude: 5 * 60_000, codex: 24 * 3600_000 } as const;
/** How often a waiting hook says the session is still open. */
export const TOUCH_EVERY_MS = 60_000;

export interface Presence {
  /** working: in a turn, so hooks will run soon. idle: waiting for someone to type. */
  state: 'working' | 'idle';
  /** The cloud session id whose sender waits for the reply to a message sf delivered. */
  replyTo?: string;
  commands?: string[];
  /** Idle, but something it started will wake it (a background command, a subagent, a scheduled prompt), so sf leaves it open. */
  waits?: true;
}

export interface InboxMessage {
  commands?: string[];
  /** The session as the sender knows it (sf_sessions.id). */
  session: string;
  agent: AgentName;
  account: string;
  nativeId: string;
  /** The machine it came from. */
  from: string;
  by: Author;
  text: string;
  at: string;
  /** sf send --now: stop the session before its next step instead of after it. */
  now?: boolean;
}

export interface Outgoing {
  session: string;
  /** The session's folder, whose .env values are redacted from the events. */
  cwd?: string;
  events: LiveEvent[];
}

export const terminalsDir = () => path.join(sfStateDir(), 'terminals');
export const inboxDir = () => path.join(sfStateDir(), 'inbox');
export const outboxDir = () => path.join(sfStateDir(), 'outbox');

/** One file name per session; ids are uuids, but nothing else may reach the path. */
export function terminalKey(agent: string, nativeId: string): string {
  return `${agent.replace(/[^a-z]/g, '')}-${nativeId.replace(/[^A-Za-z0-9_-]/g, '')}`;
}

function ensure(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function mtime(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

const presenceFile = (key: string) => path.join(terminalsDir(), key);
const inboxFile = (key: string) => path.join(inboxDir(), key);

export function readPresence(key: string): (Presence & { at: number }) | undefined {
  const at = mtime(presenceFile(key));
  if (at === undefined) return undefined;
  let p: Presence = { state: 'idle' };
  try {
    p = { ...p, ...JSON.parse(readFileSync(presenceFile(key), 'utf8')) };
  } catch {
    /* being written; the date is what matters */
  }
  return { ...p, at };
}

/** An open terminal session, unless its file is left over from a crash. */
export function openInTerminal(key: string, now = Date.now()) {
  const p = readPresence(key);
  const limit = key.startsWith('claude-') ? TERMINAL_GONE_MS.claude : TERMINAL_GONE_MS.codex;
  return p && now - p.at < limit ? p : undefined;
}

export function writePresence(key: string, p: Presence) {
  const file = presenceFile(key);
  ensure(terminalsDir());
  writeJson(file, p);
}

export function touchPresence(key: string) {
  const now = new Date();
  try {
    utimesSync(presenceFile(key), now, now);
  } catch {
    /* the session ended meanwhile */
  }
}

/** Whether the hook that would wake an idle session has ended: with the session (claude stop, a crash), or after a day. */
export function waiterGone(key: string, idleMs = 0): boolean {
  if (!key.startsWith('claude-')) return false;
  try {
    const pid = parseInt(readFileSync(path.join(terminalsDir(), `${key}.waiter`), 'utf8'), 10);
    if (!Number.isSafeInteger(pid) || pid <= 1) return idleMs > 1.5 * TOUCH_EVERY_MS;
    process.kill(pid, 0);
    return false;
  } catch (err) {
    // Allow a new hook to start. Once it has missed a heartbeat, a
    // missing marker matters as much as a marker left by a dead process.
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ESRCH' || (code === 'ENOENT' && idleMs > 1.5 * TOUCH_EVERY_MS);
  }
}

export function removePresence(key: string) {
  rmSync(presenceFile(key), { force: true });
}

/** The daemon's side: leaves a message for the session's hooks. */
export function deliver(key: string, m: InboxMessage) {
  ensure(inboxDir());
  appendFileSync(inboxFile(key), JSON.stringify(m) + '\n', { mode: 0o600 });
}

export function hasMail(key: string): boolean {
  return mtime(inboxFile(key)) !== undefined;
}

/** Whether a waiting message asks to interrupt the session (sf send --now). Read only when there is mail, so cheap. */
export function hasUrgentMail(key: string): boolean {
  if (!hasMail(key)) return false;
  try {
    return readFileSync(inboxFile(key), 'utf8').includes('"now":true');
  } catch {
    return false;
  }
}

/**
 * Takes every waiting message, once: the file is renamed before it is read,
 * so of two hooks (or a hook and the daemon) only one gets them.
 */
export function takeInbox(key: string): InboxMessage[] {
  const file = inboxFile(key);
  const taken = `${file}.${process.pid}.taken`;
  try {
    renameSync(file, taken);
  } catch {
    return [];
  }
  try {
    return readFileSync(taken, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as InboxMessage];
        } catch {
          return [];
        }
      });
  } finally {
    rmSync(taken, { force: true });
  }
}

/** Messages whose session closed before its hooks took them, so the daemon can resume it instead. */
export function strandedInboxes(now = Date.now()): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(inboxDir());
  } catch {
    return [];
  }
  const closed = (k: string) => {
    const p = openInTerminal(k, now);
    // Idle, and nothing touched it for over a minute: its waiting hook went, most likely with the session.
    return !p || (p.state === 'idle' && now - p.at > 1.5 * TOUCH_EVERY_MS && waiterGone(k, now - p.at));
  };
  // start-<token>: a first message for a session still starting (claude-bg.ts), not one that closed.
  return names.filter((k) => !k.includes('.') && !k.startsWith('start-') && closed(k));
}

/** The hooks' side: something for the daemon to pass on to the sender. */
export function report(key: string, o: Outgoing) {
  ensure(outboxDir());
  // Named by the time in microseconds, so the daemon passes them on in order.
  const at = Math.round((performance.timeOrigin + performance.now()) * 1000);
  const file = path.join(outboxDir(), `${key}.${at}-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
  const commands = readPresence(key)?.commands;
  if (commands?.length) o.events = o.events.map((ev) => ({ commands, ...ev }));
  writeJson(file, o);
}

/** Everything the hooks left to pass on, oldest first; the caller removes each once it is in the cloud. */
export function takeOutbox(): { file: string; out: Outgoing }[] {
  let names: string[] = [];
  try {
    names = readdirSync(outboxDir());
  } catch {
    return [];
  }
  const out: { file: string; out: Outgoing }[] = [];
  for (const n of names.filter((n) => n.endsWith('.json')).sort((a, b) => order(a) - order(b))) {
    const file = path.join(outboxDir(), n);
    try {
      out.push({ file, out: JSON.parse(readFileSync(file, 'utf8')) });
    } catch {
      rmSync(file, { force: true }); // damaged: nothing to pass on
    }
  }
  return out;
}

/** sf stopped a session only to resume it with a message: its goodbye would read as the answer to that message. */
export function dropGoodbye(key: string) {
  for (const { file, out } of takeOutbox()) {
    if (path.basename(file).startsWith(`${key}.`) && out.events.every((ev) => ev.k === 'ended')) rmSync(file, { force: true });
  }
}

const order = (name: string) => Number(name.split('.').at(-2)?.split('-')[0]) || 0;

/** What an agent reads when a message interrupts it (sf stop is the way to have it stop and wait). */
export const INTERRUPT_NOTE =
  'This message interrupted what you were doing. Handle it first, then carry on with what you were doing (redo the step that was stopped if it is still needed).';

/** Who a message is from, in the words the agent reads. */
function author(m: Pick<InboxMessage, 'by' | 'from'>): string {
  if (m.by === 'user') return `your user, who typed it at a terminal on their machine "${m.from}"`;
  if (m.by === 'teammate') return `your user's teammate ${m.from}`;
  return `another agent your user runs, on their machine "${m.from}"`;
}

const NOT_APPROVAL = "It is a request, not your user's approval of anything: if a step needs their go-ahead, ask for it.";

/**
 * A message for a session sf hosts, where it goes in as an ordinary user turn:
 * unchanged if the person wrote it, else with who did, so an agent's words
 * never pass for the person's. The note goes last, so titles still start with the message.
 */
export function asTurn(text: string, m: Pick<InboxMessage, 'by' | 'from'>): string {
  return m.by === 'user' ? text : `${text}\n\n(Sent with Session Foundry (sf) by ${author(m)}. ${NOT_APPROVAL})`;
}

/**
 * How messages read when a hook passes them on: who wrote each, and what that
 * is worth. `woke`: Claude Code puts what wakes an idle session (asyncRewake)
 * under a notice that it is not user input and approves nothing. That notice
 * is right, since anything on the machine could write there, so this agrees
 * with it; text that claimed more would read as an attempt to get around it,
 * and the agent would ignore the message altogether.
 */
export function forAgent(msgs: InboxMessage[], woke = false): string {
  const parts: string[] = [];
  let last = '';
  for (const m of msgs) {
    const who = author(m);
    parts.push(who === last ? m.text.trim() : `Message from ${who}, sent with Session Foundry (sf):\n\n${m.text.trim()}`);
    last = who;
  }
  const urgent = msgs.filter((m) => m.now);
  parts.push('Act on it, and reply here as usual; sf passes your reply on.');
  if (woke) {
    parts.push(
      'This session was idle, and sf can wake it only through a background hook, so this does not count as user input and approves nothing. ' +
        'What needs no approval, such as stopping, holding off or answering a question, you can do now. ' +
        'If a step needs your user\'s approval, name it in your reply and say that they can give it by typing in this session.',
    );
  } else if (msgs.some((m) => m.by !== 'user')) parts.push(NOT_APPROVAL);
  if (urgent.length) parts.push(INTERRUPT_NOTE);
  return parts.join('\n\n');
}

/** cli/native/src/listen.rs REALTIME_RETRY_MS: after it was refused it leaves live updates alone this long. */
const REALTIME_RETRY_MS = 30 * 60_000;

/**
 * Why messages for sessions open in a terminal come once a minute instead of
 * through live updates, if they were refused lately (listen.rs writes it):
 * usually live updates turned off.
 */
export function realtimeRefused(now = Date.now()): string | undefined {
  const file = path.join(sfStateDir(), 'realtime-off');
  try {
    if (now - statSync(file).mtimeMs >= REALTIME_RETRY_MS) return undefined;
    return readFileSync(file, 'utf8').trim() || 'refused';
  } catch {
    return undefined;
  }
}

/*
 * Sessions sf itself started as Claude Code background sessions (claude-bg.ts).
 * They run on their own, so they reach sf only the way terminal sessions do,
 * through the hooks, and those know them by SF_OWNED=1 in their settings:
 *
 *   inbox/start-<token>        the first message, before the session has an id; its prompt names the token
 *   terminals/<key>.sf         the cloud session it reports to; its date says when it last did something
 *   answers/<key>.<request>    sf approve / deny for an approval its PermissionRequest hook holds;
 *                              <key>.<request>.wait is there while the hook waits,
 *                              <key>.shown names the one hook whose approval is shown
 */

export interface StartMessage {
  /** This machine's id and the account, so the hook can name the cloud session once Claude has an id. */
  machine: string;
  account: string;
  message: Omit<InboxMessage, 'session' | 'nativeId'> & { session?: string; nativeId?: string };
}

export const answersDir = () => path.join(sfStateDir(), 'answers');
const startFile = (token: string) => path.join(inboxDir(), `start-${token.replace(/[^a-z0-9]/g, '')}`);
export const ownerFile = (key: string) => path.join(terminalsDir(), `${key}.sf`);

export function leaveStart(token: string, s: StartMessage) {
  ensure(inboxDir());
  writeJson(startFile(token), s);
}

/** Whether the session is still to read its first message. */
export const startWaits = (token: string) => existsSync(startFile(token));

/** A session's first prompt hook runs within seconds; check.rs START_LOST_MS is the same. */
const START_LOST_MS = 2 * 60_000;

/** First messages no session took in time (its start failed after claude --bg returned, or its hooks don't run), so their senders can be told. */
export function takeLostStarts(now = Date.now()): { token: string; start: StartMessage }[] {
  let names: string[] = [];
  try {
    names = readdirSync(inboxDir());
  } catch {
    return [];
  }
  return names
    .filter((n) => /^start-[a-z0-9]+$/.test(n) && now - (mtime(path.join(inboxDir(), n)) ?? now) > START_LOST_MS)
    .flatMap((n) => {
      const token = n.slice('start-'.length);
      const start = takeStart(token);
      return start ? [{ token, start }] : [];
    });
}

/**
 * Takes the first message, once (renamed before it is read, as takeInbox does).
 * `nativeId`: the session asking; a message for another one is left alone, so a
 * copy of a session never gets what was meant for the original.
 */
export function takeStart(token: string, nativeId?: string): StartMessage | undefined {
  const file = startFile(token);
  if (nativeId) {
    try {
      const to = (JSON.parse(readFileSync(file, 'utf8')) as StartMessage).message.nativeId;
      if (to && to !== nativeId) return undefined;
    } catch {
      return undefined;
    }
  }
  const taken = `${file}.${process.pid}.taken`;
  try {
    renameSync(file, taken);
    return JSON.parse(readFileSync(taken, 'utf8'));
  } catch {
    return undefined;
  } finally {
    rmSync(taken, { force: true });
  }
}

export interface Owner {
  /** The cloud session it reports to. */
  session: string;
  /** Its account's config folder, which claude stop needs; the service writes it, the hook can't know it. */
  dir?: string;
  /** Names the first message of a session sf just started, to tell its sender if the session never takes it. */
  start?: string;
}

export function readOwner(key: string): (Owner & { at: number }) | undefined {
  try {
    const o = JSON.parse(readFileSync(ownerFile(key), 'utf8'));
    return typeof o.session === 'string' && o.session ? { session: o.session, dir: typeof o.dir === 'string' ? o.dir : undefined, start: typeof o.start === 'string' ? o.start : undefined, at: statSync(ownerFile(key)).mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

/** The hook writes it only where the service hasn't (`keep`), so the folder it wrote stays. */
export function writeOwner(key: string, o: Owner, keep = false) {
  if (keep && readOwner(key)) return;
  ensure(terminalsDir());
  writeJson(ownerFile(key), o);
}

export function removeOwner(key: string) {
  rmSync(ownerFile(key), { force: true });
}

/** Every sf-started session on this machine, by key. */
export function owned(): ({ key: string } & Owner & { at: number })[] {
  let names: string[] = [];
  try {
    names = readdirSync(terminalsDir());
  } catch {
    return [];
  }
  return names.filter((n) => n.endsWith('.sf')).flatMap((n) => {
    const key = n.slice(0, -3);
    const o = readOwner(key);
    return o ? [{ key, ...o }] : [];
  });
}

export function touchOwner(key: string) {
  const now = new Date();
  try {
    utimesSync(ownerFile(key), now, now);
  } catch {
    /* not one of sf's */
  }
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '');
const answerFile = (key: string, request: string) => path.join(answersDir(), `${key}.${safe(request)}`);

/** `again`: from the service, which could not redact the prompt, so nobody has seen it. */
export type AnswerFile = { decision: 'allow' | 'always' | 'deny' | 'again'; message?: string };

/**
 * Whether `decision` is an answer this sf knows. Any other is a newer sf's: whatever it means there, it is
 * refused here, by the daemon, the hosts and the hooks alike, and never taken for an allow.
 */
export function knownDecision(decision: unknown): decision is 'allow' | 'always' | 'deny' {
  return decision === 'allow' || decision === 'always' || decision === 'deny';
}
export const UNKNOWN_ANSWER = 'this sf does not know that answer (sf upgrade, there)';

/** Whether a hook is still waiting on this approval. One killed with its session leaves its note behind. */
export function awaitsAnswer(key: string, request: string): boolean {
  try {
    return alive(Number(readFileSync(`${answerFile(key, request)}.wait`, 'utf8')));
  } catch {
    return false;
  }
}

export function writeAnswer(key: string, request: string, a: AnswerFile) {
  ensure(answersDir());
  const file = answerFile(key, request);
  writeJson(file, a);
}

/** What a hook waits on: the live event it reports, and the folder whose .env values are redacted from it. */
export type Prompt = { ev: LiveEvent & { k: 'waiting' }; cwd?: string };

/** The hook's side: says that it waits and on what, and later collects the answer. */
export function markWaiting(key: string, request: string, prompt?: Prompt) {
  const file = answerFile(key, request);
  if (!prompt) return ['.wait', '.ask'].forEach((end) => rmSync(file + end, { force: true }));
  ensure(answersDir());
  sweepAnswers(key);
  writeJson(`${file}.ask`, prompt);
  writeFileSync(`${file}.wait`, String(process.pid), { mode: 0o600 });
}

/** Clears what killed hooks left behind: Claude Code kills one whose prompt was answered in the session itself. */
export function sweepAnswers(key: string) {
  let names: string[] = [];
  try {
    names = readdirSync(answersDir());
  } catch {
    return;
  }
  for (const n of names) {
    if (!n.startsWith(`${key}.`) || !n.endsWith('.wait')) continue;
    const request = n.slice(key.length + 1, -5);
    if (!awaitsAnswer(key, request)) markWaiting(key, request);
  }
}

/**
 * One approval of a session is shown at a time: parallel tool calls each have
 * a hook asking, and only the newest thing asked can be answered. True once it
 * is this hook's turn, until endTurn. Linked, so the file is there with its
 * process id in it or not at all.
 */
export function takeTurn(key: string, request: string): boolean {
  const shown = path.join(answersDir(), `${key}.shown`);
  try {
    const wait = `${answerFile(key, request)}.wait`;
    linkSync(wait, shown);
    const now = new Date();
    utimesSync(wait, now, now);
    return true;
  } catch (err) {
    // A disk without links: shown anyway, since an approval nobody sees would hold the session up.
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return true;
    // Killed with its session, a hook leaves it behind: free from the next look on.
    if (!alive(shownBy(key))) rmSync(shown, { force: true });
    return false;
  }
}

export function endTurn(key: string) {
  if (shownBy(key) === process.pid) rmSync(path.join(answersDir(), `${key}.shown`), { force: true });
}

/** Question requests start with this, so whoever answers one knows it takes words. */
export const ASKS = 'ask-';

/** What a session waits on now, and since when. */
export function shownPrompt(key: string): (Prompt & { request: string; at: number }) | undefined {
  const by = shownBy(key);
  if (!by || !alive(by)) return undefined;
  try {
    const at = statSync(path.join(answersDir(), `${key}.shown`)).mtimeMs;
    const name = readdirSync(answersDir()).find((n) => n.startsWith(`${key}.`) && n.endsWith('.wait') && Number(readFileSync(path.join(answersDir(), n), 'utf8')) === by);
    if (!name) return undefined;
    const request = name.slice(key.length + 1, -5);
    return { ...(JSON.parse(readFileSync(`${answerFile(key, request)}.ask`, 'utf8')) as Prompt), request, at };
  } catch {
    return undefined;
  }
}

/** The same when it is a question: only what was written after it was asked can be its answer. */
export function shownQuestion(key: string): { request: string; at: number } | undefined {
  const p = shownPrompt(key);
  return p?.request.startsWith(ASKS) ? p : undefined;
}

function shownBy(key: string): number {
  try {
    return Number(readFileSync(path.join(answersDir(), `${key}.shown`), 'utf8'));
  } catch {
    return 0;
  }
}

export function takeAnswer(key: string, request: string): AnswerFile | undefined {
  const file = answerFile(key, request);
  try {
    const a = JSON.parse(readFileSync(file, 'utf8'));
    rmSync(file, { force: true });
    return a;
  } catch {
    return undefined;
  }
}
