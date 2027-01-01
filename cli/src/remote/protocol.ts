import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentName, SessionKey } from '../model.js';
import { decryptText, encryptText, type Keys } from '../sync/crypto.js';
import { sfStateDir, shortHash, writeJson } from '../util.js';
import { openSealed, sealTo, signWith, verifyWith, type DeviceKey, type SealKey, type TrustedMachine } from './device.js';
import type { TeamConsent } from './policy.js';

/**
 * What travels between machines through the provider. Each row's body is
 * encrypted with the content key, bound to the row's id and addresses, and the
 * whole row is signed with the sender's device key. A receiver checks the
 * signature against its own list of trusted machines before it decrypts, and
 * refuses anything stale or already seen.
 */

/** Which session a command is about, as the target machine knows it. */
export interface SessionRef extends SessionKey {
  agent: AgentName;
  /** sf_sessions.id on the target machine. */
  session: string;
}

/**
 * Who wrote a message: the person at a terminal, or an agent that ran sf. The
 * session is told, because only a person can approve something; a message an
 * agent wrote, even one passing on what the person said, is a request. The
 * sending machine sets it (client.ts); the receiving one marks a teammate's
 * itself, and takes anything but `user` as an agent's (service.ts).
 */
export type Author = 'user' | 'agent' | 'teammate';

/** How the answer to a screen command starts when the person must first agree to move the session. */
export const ASK_MOVE = 'move: ';

export type Command =
  /**
   * now: interrupt the turn the session is in (like Esc) instead of waiting
   * for it to end; the session then carries on with what it was doing.
   */
  | ({ kind: 'send'; text: string; now?: boolean; via?: string; by?: Author; /** From the web app, or --as-user: it may leave its terminal for this, as for screen (below). */ move?: true } & SessionRef)
  | ({ kind: 'answer'; request: string; decision: 'allow' | 'always' | 'deny'; message?: string; /** Asked's, given back. */ asked?: number } & SessionRef)
  /** What the session waits on, word for word (Asked): for a browser, which can't read the live events, and of a session the person opened, which has none. */
  | ({ kind: 'asks' } & SessionRef)
  | ({ kind: 'stop' } & SessionRef)
  /**
   * Someone is watching this session with sf attach (viewer: one id per
   * attach, so two on the same machine are told apart). The target follows the
   * session's transcript and sends every step as live events while the lease
   * lasts; sent again every minute to keep it, and with leave when they go.
   * While someone is attached, messages not sent through an attach (via) are
   * held until they leave. Needs remote control on, like send.
   */
  | ({ kind: 'attach'; viewer: string; leave?: boolean } & SessionRef)
  /**
   * sf attach's real screen: the session's own agent, live (screen.ts). The
   * target runs `claude attach` or `codex resume` in a terminal of its own
   * (pty), or opens Codex's server for the sender's own Codex (codex), and
   * carries it on a channel of its own on live updates, encrypted
   * with key, a fresh AES-256 key that only this command carries. Full
   * keyboard control, as at that machine: allowed by remote control on,
   * and never to teammates (not in TEAM_KINDS). A Claude session idle in a
   * terminal there has no screen to share until it moves to the background,
   * which closes it in that terminal: the target answers ASK_MOVE with that,
   * and does it only when asked again with move, which the person said yes to.
   */
  | ({ kind: 'screen'; channel: string; key: string; mode: 'pty' | 'codex'; cols: number; rows: number; move?: true } & SessionRef)
  /**
   * A new session. The target picks its id and reports it in the result (see
   * Started). `name` is its title in the agent's own lists and in sf. Without
   * one the target makes none from `text`, which stays off every command line:
   * a Claude background session is sf-<id>, any other has its first message.
   */
  | { kind: 'start'; agent: AgentName; account?: string; dir: string; text: string; name?: string; by?: Author }
  /**
   * Sign an agent account in again (or for the first time, with add). The
   * target starts the agent's own sign-in and answers with its link (see
   * LoginStarted); how it ends comes as live events on `login`. One of MANAGE.
   */
  | { kind: 'login'; agent: AgentName; account?: string; add?: boolean }
  /** The code Claude's sign-in page showed, for the sign-in waiting on that account. */
  | { kind: 'login-code'; agent: AgentName; account?: string; code: string }
  /** Change an account's name there (to), or take it off sf's list. Needs sf remote on there, unlike a sign-in. */
  | { kind: 'account'; agent: AgentName; account: string; to?: string }
  /** The web app asks which accounts there are and whether each is signed in: it can't read the report on sf_machines. */
  | { kind: 'accounts' }
  /**
   * Update sf there (sf upgrade, without asking for anything). The target
   * answers at once with where the outcome goes (UpgradeStarted); the update
   * posts it as a live event there when it ends. One of MANAGE.
   */
  | { kind: 'upgrade' }
  /**
   * What the target takes from a team's members from now on (TeamConsent in
   * policy.ts), or nothing any more without `team`. sf team put machine
   * and rm machine send it when they are run on another of the person's
   * machines: the yes is the target's own, and only a command made with the
   * person's keys may give it, never the database. So it is no teammate's or
   * browser's to send (not in TEAM_KINDS or BROWSER_KINDS), and like every
   * kind but MANAGE it needs sf remote on there.
   */
  | { kind: 'team'; team?: TeamConsent }
  /**
   * An app the user connected asks the machine that let it in for one of APP_TOOLS: that machine runs
   * the command itself and answers with what it printed. Only an app sends it (openBrowserCommand).
   */
  | { kind: 'tool'; name: string; input: Record<string, unknown> };

/**
 * Looking after the machine itself: taken from your own machines (trusted,
 * signed) whether or not remote control is on, so one machine can keep every
 * other one updated and signed in. Everything else needs sf remote on.
 */
export const MANAGE: ReadonlySet<Command['kind']> = new Set(['upgrade', 'login', 'login-code']);

/** The target's answer to an upgrade command: the sf_live session id its outcome is posted to. */
export interface UpgradeStarted {
  upgrade: string;
}

/** The target's answer to a login command, as JSON in the command's result. */
export interface LoginStarted {
  /** The sf_live session id that the sign-in's outcome is posted to. */
  login: string;
  agent: AgentName;
  account: string;
  url: string;
  code?: string;
  paste: boolean;
  expiresAt: string;
}

/** What the target says about a session it started, as JSON in the command's result. */
export interface Started {
  account: string;
  nativeId: string;
  cwd: string;
}

export interface CommandEnvelope {
  command: Command;
  issuedAt: string;
  expiresAt: string;
}

export interface CommandRow {
  id: string;
  target_machine: string;
  sender_machine: string;
  /** Set in place of sender_machine on a browser's command (browser.ts), which carries no signature. */
  sender_browser?: string | null;
  /** Set on a teammate's command (sf_team_command): who sent it, and in the clear, its kind and session. */
  sender_owner?: string | null;
  kind?: string | null;
  session_id?: string | null;
  body: string;
  sig: string;
  status?: string;
  result?: string | null;
  result_sig?: string | null;
  created_at?: string;
}

/** Commands that act on a waiting prompt expire sooner than messages, so a stale approval never lands late. */
export const EXPIRY_MS = {
  send: 24 * 3600_000,
  start: 24 * 3600_000,
  stop: 15 * 60_000,
  // A lease renewed every minute: a late one is of no use.
  attach: 2 * 60_000,
  // Someone waits at a terminal for it.
  screen: 60_000,
  answer: 15 * 60_000,
  asks: 60_000,
  // A sign-in link is wanted now, and its code lasts minutes.
  login: 15 * 60_000,
  'login-code': 15 * 60_000,
  account: 15 * 60_000,
  // Someone waits on a page for it.
  accounts: 60_000,
  // A machine that is off for a day still updates when it is back.
  upgrade: 24 * 3600_000,
  // No longer than the others: SeenIds forgets a command an hour after the longest of them.
  team: 24 * 3600_000,
  // The app's request waits for it (WAIT_MS at the provider).
  tool: 60_000,
} as const;
/** Tolerated clock difference between machines. */
const SKEW_MS = 5 * 60_000;

const cmdAad = (id: string, sender: string, target: string) => `sf-cmd-v1:${id}:${sender}:${target}`;
const cmdSigned = (r: Pick<CommandRow, 'id' | 'sender_machine' | 'target_machine' | 'body'>) => `sf-cmd-v1|${r.id}|${r.sender_machine}|${r.target_machine}|${r.body}`;
const resultAad = (id: string, target: string) => `sf-result-v1:${id}:${target}`;
const resultSigned = (id: string, target: string, status: string, result: string) => `sf-result-v1|${id}|${target}|${status}|${result}`;

export function sealCommand(keys: Keys, dk: DeviceKey, sender: string, target: string, command: Command, now = Date.now()): CommandRow {
  const id = randomUUID();
  const env: CommandEnvelope = { command, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + EXPIRY_MS[command.kind]).toISOString() };
  const body = encryptText(keys, JSON.stringify(env), cmdAad(id, sender, target));
  const row = { id, sender_machine: sender, target_machine: target, body };
  return { ...row, sig: signWith(dk, cmdSigned(row)) };
}

export class Rejected extends Error {}

/**
 * Checks and opens a command addressed to `self`. Throws Rejected with a
 * reason for anything that must not run.
 */
export function openCommand(keys: Keys, trusted: Map<string, TrustedMachine>, self: string, row: CommandRow, seen: SeenIds, now = Date.now()): CommandEnvelope {
  if (row.target_machine !== self) throw new Rejected('addressed to another machine');
  const sender = trusted.get(row.sender_machine);
  if (!sender) throw new Rejected('sender is not a trusted machine');
  if (!verifyWith(sender.publicKey, cmdSigned(row), row.sig)) throw new Rejected('bad signature');
  if (seen.has(row.id)) throw new Rejected('already handled');
  let env: CommandEnvelope;
  try {
    env = JSON.parse(decryptText(keys, row.body, cmdAad(row.id, row.sender_machine, row.target_machine)));
  } catch {
    throw new Rejected('does not decrypt with this key');
  }
  checkTimes(env, now);
  return env;
}

export function checkTimes(env: CommandEnvelope, now: number) {
  if (Date.parse(env.issuedAt) > now + SKEW_MS) throw new Rejected('issued in the future');
  if (Date.parse(env.expiresAt) + SKEW_MS < now) throw new Rejected('expired');
}

export function sealResult(keys: Keys, dk: DeviceKey, row: CommandRow, status: string, message: string) {
  const result = encryptText(keys, message, resultAad(row.id, row.target_machine));
  return { status, result, result_sig: signWith(dk, resultSigned(row.id, row.target_machine, status, result)), updated_at: new Date().toISOString() };
}

/** The target's answer to a command, if it is signed by the target. */
export function openResult(keys: Keys, trusted: Map<string, TrustedMachine>, row: CommandRow): { status: string; message: string } | undefined {
  if (!row.status || row.status === 'queued' || !row.result || !row.result_sig) return undefined;
  const target = trusted.get(row.target_machine);
  if (!target || !verifyWith(target.publicKey, resultSigned(row.id, row.target_machine, row.status, row.result), row.result_sig)) return undefined;
  try {
    return { status: row.status, message: decryptText(keys, row.result, resultAad(row.id, row.target_machine)) };
  } catch {
    return undefined;
  }
}

// ---- Live events ----

/** `commands`: the messages whose turn it belongs to (sf_commands.id), so each sender sees only its own. */
export type LiveEvent = { commands?: string[] } & (
  | { k: 'user'; text: string }
  | { k: 'text'; text: string }
  | { k: 'tool'; text: string }
  /**
   * From the transcript, while someone is attached (follow.ts): a step with
   * its full command, diff or plan in detail; the end of a tool's output; and
   * what was said between steps.
   */
  | { k: 'step'; text: string; detail?: string }
  | { k: 'out'; text: string; error?: boolean }
  | { k: 'say'; who: 'user' | 'agent'; text: string }
  /** Someone attached to the session, or left it (text: from which machine). */
  | { k: 'attached'; text: string }
  | { k: 'left'; text: string }
  | { k: 'waiting'; request: string; what: 'approval' | 'question'; text: string }
  | { k: 'answered'; request: string; text: string }
  | { k: 'done'; text?: string }
  /** The turn ended, but what it left running (text) wakes the session when it ends, and the work goes on: not done yet. */
  | { k: 'background'; text: string }
  | { k: 'error'; text: string }
  | { k: 'ended'; text?: string });

/** The answer to `asks`: the request an answer names. Nothing (null) when it waits on no prompt. */
export type Asked = { request: string; what: 'approval' | 'question'; text: string; asked?: number } | null;

export type Waiting = LiveEvent & { k: 'waiting'; at?: string };

// A hidden prompt must be matched to its eventual answer without sending
// the identifier that would let a client approve it sight unseen.
export const hiddenRequest = (request: string) => `note-redaction-${shortHash(request, 24)}`;
export const isHidden = (request: string) => request.startsWith('note-redaction-');

/** Whether what a session waits on is known from this event on, whatever came before it. */
export const settles = (ev: LiveEvent): boolean => ['waiting', 'done', 'background', 'ended', 'error', 'user'].includes(ev.k);

/** Replaying live events must give status, inbox, attach and replies the same prompt. */
export function pendingAfter(waiting: Waiting | undefined, ev: LiveEvent): Waiting | undefined {
  if (ev.k === 'waiting') return ev;
  if (!waiting || settles(ev)) return undefined;
  if (ev.k === 'answered' && (ev.request === waiting.request || waiting.request === hiddenRequest(ev.request))) return undefined;
  return waiting;
}

/**
 * The short name of one thing a session waits on, given back with sf approve
 * and sf deny, so an answer reaches what the user was shown and nothing else.
 * Made from when it was asked and its text too: Codex numbers its own requests
 * from the start again after a restart. None for a question that only the
 * session itself can answer (note-).
 */
export function requestId(w: Waiting): string | undefined {
  return w.request.startsWith('note-') ? undefined : shortHash(`${w.request}:${w.at}:${w.text}`, 8);
}

export interface LiveRow {
  id: string;
  seq?: number;
  session_id: string;
  machine_id: string;
  body: string;
  sig: string;
  created_at?: string;
  /** A copy sealed for a teammate's machine (who sent to or watches the session). */
  reader?: string | null;
  reader_machine?: string | null;
}

const liveAad = (id: string, session: string, machine: string) => `sf-live-v1:${id}:${session}:${machine}`;
const liveSigned = (r: Pick<LiveRow, 'id' | 'session_id' | 'machine_id' | 'body'>) => `sf-live-v1|${r.id}|${r.session_id}|${r.machine_id}|${r.body}`;

export function sealEvent(keys: Keys, dk: DeviceKey, machine: string, session: string, ev: LiveEvent, now = Date.now()): LiveRow {
  const id = randomUUID();
  const body = encryptText(keys, JSON.stringify({ ...ev, at: new Date(now).toISOString() }), liveAad(id, session, machine));
  const row = { id, session_id: session, machine_id: machine, body };
  return { ...row, sig: signWith(dk, liveSigned(row)) };
}

/** A live event, if it is signed by a trusted machine and decrypts; otherwise undefined. */
export function openEvent(keys: Keys, trusted: Map<string, TrustedMachine>, row: LiveRow): (LiveEvent & { at: string }) | undefined {
  const m = trusted.get(row.machine_id);
  if (!m || !verifyWith(m.publicKey, liveSigned(row), row.sig)) return undefined;
  try {
    return JSON.parse(decryptText(keys, row.body, liveAad(row.id, row.session_id, row.machine_id)));
  } catch {
    return undefined;
  }
}

// ---- A teammate's commands and events ----
//
// The same rows, but sealed to the other machine's seal key instead of the
// content key both machines of one person share. The signatures also cover
// what the database reads in the clear (kind, session, reader), so it can't
// be swapped for another under a valid body.

/** What a teammate may ask of a session on your machine, or of a team machine. */
export const TEAM_KINDS: ReadonlySet<Command['kind']> = new Set(['send', 'answer', 'stop', 'attach', 'start']);

export interface Peer {
  id: string;
  publicKey: string;
  sealKey?: string;
}

const teamAad = (id: string, sender: string, target: string) => `sf-tcmd-v1:${id}:${sender}:${target}`;
const teamSigned = (r: Pick<CommandRow, 'id' | 'sender_machine' | 'target_machine' | 'body' | 'kind' | 'session_id'>) =>
  `sf-tcmd-v1|${r.id}|${r.sender_machine}|${r.target_machine}|${r.kind}|${r.session_id ?? ''}|${r.body}`;
const teamResultAad = (id: string, target: string) => `sf-tresult-v1:${id}:${target}`;
const teamResultSigned = (id: string, target: string, status: string, result: string) => `sf-tresult-v1|${id}|${target}|${status}|${result}`;
const teamLiveAad = (id: string, session: string, machine: string, reader: string) => `sf-tlive-v1:${id}:${session}:${machine}:${reader}`;
const teamLiveSigned = (r: LiveRow) => `sf-tlive-v1|${r.id}|${r.session_id}|${r.machine_id}|${r.reader_machine}|${r.body}`;

function sealable(m: Peer): string {
  if (!m.sealKey) throw new Error('that machine has no seal key yet: its owner runs sf upgrade there');
  return m.sealKey;
}

export function sealTeamCommand(dk: DeviceKey, sender: string, target: Peer, command: Command, now = Date.now()) {
  const id = randomUUID();
  const env: CommandEnvelope = { command, issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + EXPIRY_MS[command.kind]).toISOString() };
  const body = sealTo(sealable(target), JSON.stringify(env), teamAad(id, sender, target.id));
  const row = { id, sender_machine: sender, target_machine: target.id, body, kind: command.kind, session_id: 'session' in command ? command.session : null };
  return { ...row, sig: signWith(dk, teamSigned(row)) };
}

/** Opens a teammate's command to `self`, once the database said who sent it (sf_command_sender). */
export function openTeamCommand(sk: SealKey, sender: Peer, self: string, row: CommandRow, seen: SeenIds, now = Date.now()): CommandEnvelope {
  if (row.target_machine !== self) throw new Rejected('addressed to another machine');
  if (row.sender_machine !== sender.id || !verifyWith(sender.publicKey, teamSigned(row), row.sig)) throw new Rejected('bad signature');
  if (seen.has(row.id)) throw new Rejected('already handled');
  let env: CommandEnvelope;
  try {
    env = JSON.parse(openSealed(sk, row.body, teamAad(row.id, row.sender_machine, row.target_machine)));
  } catch {
    throw new Rejected('does not open with this machine\'s seal key');
  }
  const c = env.command;
  if (c.kind !== row.kind || ('session' in c ? c.session : null) !== (row.session_id ?? null)) throw new Rejected('kind or session does not match what was checked');
  if (!TEAM_KINDS.has(c.kind)) throw new Rejected(`a teammate can't send ${c.kind}`);
  checkTimes(env, now);
  return env;
}

export function sealTeamResult(dk: DeviceKey, row: CommandRow, sender: Peer, status: string, message: string) {
  const result = sealTo(sealable(sender), message, teamResultAad(row.id, row.target_machine));
  return { status, result, result_sig: signWith(dk, teamResultSigned(row.id, row.target_machine, status, result)), updated_at: new Date().toISOString() };
}

export function openTeamResult(sk: SealKey, target: Peer, row: CommandRow): { status: string; message: string } | undefined {
  if (!row.status || row.status === 'queued' || !row.result || !row.result_sig || target.id !== row.target_machine) return undefined;
  if (!verifyWith(target.publicKey, teamResultSigned(row.id, row.target_machine, row.status, row.result), row.result_sig)) return undefined;
  try {
    return { status: row.status, message: openSealed(sk, row.result, teamResultAad(row.id, row.target_machine)) };
  } catch {
    return undefined;
  }
}

/** A copy of a live event for one teammate's machine. */
export function sealTeamEvent(dk: DeviceKey, machine: string, session: string, reader: Peer & { owner: string }, ev: LiveEvent & { at?: string }, now = Date.now()): LiveRow {
  const id = randomUUID();
  const body = sealTo(sealable(reader), JSON.stringify({ at: new Date(now).toISOString(), ...ev }), teamLiveAad(id, session, machine, reader.id));
  const row: LiveRow = { id, session_id: session, machine_id: machine, body, sig: '', reader: reader.owner, reader_machine: reader.id };
  return { ...row, sig: signWith(dk, teamLiveSigned(row)) };
}

export function openTeamEvent(sk: SealKey, self: string, m: Peer, row: LiveRow): (LiveEvent & { at: string }) | undefined {
  if (row.reader_machine !== self || row.machine_id !== m.id || !verifyWith(m.publicKey, teamLiveSigned(row), row.sig)) return undefined;
  try {
    return JSON.parse(openSealed(sk, row.body, teamLiveAad(row.id, row.session_id, row.machine_id, self)));
  } catch {
    return undefined;
  }
}

// ---- Replay protection ----

/**
 * Ids of commands this machine has already handled, kept until well past
 * their expiry. Ids are unique there, but someone with the login could
 * set a done command back to queued; this list is what stops a second run.
 */
export class SeenIds {
  private ids: Record<string, number> = {};
  constructor(private file = path.join(sfStateDir(), 'remote-seen.json')) {
    try {
      this.ids = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      /* none yet */
    }
  }
  has(id: string) {
    return id in this.ids;
  }
  add(id: string, now = Date.now()) {
    this.ids[id] = now;
    const keep = EXPIRY_MS.send + 2 * SKEW_MS + 3600_000;
    for (const [k, t] of Object.entries(this.ids)) if (now - t > keep) delete this.ids[k];
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeJson(this.file, this.ids);
  }
}
