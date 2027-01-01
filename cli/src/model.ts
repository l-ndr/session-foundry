/**
 * The shared session format. A session is a conversation that an agent can use as
 * context, from a coding agent or an add-on. Every agent adapter reads its native transcript
 * into this shape and can write this shape back out as a native transcript,
 * which is what lets a session continue in another agent.
 */

export const AGENTS = ['claude', 'codex'] as const;
export type AgentName = typeof AGENTS[number];
/** Where a session was read from: an agent, or an add-on by its name (addons.ts), whose sessions are only read. */
export type Source = AgentName | (string & {});
export const isAgent = (s: string): s is AgentName => (AGENTS as readonly string[]).includes(s);
/** An agent, or a name an add-on can have (is_name in cli/native/src/addons.rs). */
export const isSource = (s: unknown): s is Source => typeof s === 'string' && /^[a-z][a-z0-9-]{0,29}$/.test(s);

/** The part of a conversation kept for search and for the last prompt and reply. */
export interface Message {
  role: 'user' | 'assistant';
  text: string;
  ts?: string;
}

/** A tool call that every agent can express natively: run a shell command. */
export const SHELL_TOOL = 'shell';

export type SfEvent =
  | ({ kind: 'message' } & Message)
  | { kind: 'reasoning'; text: string; ts?: string }
  | {
      kind: 'tool_call';
      id: string;
      /** `shell` for shell commands, otherwise the native tool name. */
      name: string;
      /** For `shell`: { command: string, workdir?: string }. Otherwise the native input. */
      input: unknown;
      ts?: string;
    }
  | { kind: 'tool_result'; callId: string; output: string; isError?: boolean; ts?: string };

interface SessionMetadata {
  agent: Source;
  /** The agent's own session id. */
  nativeId: string;
  cwd?: string;
  gitBranch?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SfSession extends SessionMetadata {
  model?: string;
  events: SfEvent[];
}

/** An indexed transcript, local or synced. Loading its events is optional. */
export interface SessionInfo extends SessionMetadata {
  /** Account name (see accounts.ts). */
  account: string;
  path: string;
  title?: string;
  updatedAt: string;
  /** Last message text, shortened. */
  lastMessage?: string;
  sizeBytes: number;
  /** The transcript is a subagent's: the native id of the session it worked for, which is the one that is listed. */
  partOf?: string;
  /** Set for sessions that live on another machine and are known from the cloud. */
  machine?: string;
  remoteId?: string;
  /** Last successful cloud upload of this session. */
  syncedAt?: string;
  /** sf_machines.id of the machine a remote session lives on. */
  machineId?: string;
  /** running, waiting, idle or error, when known (see remote/). */
  state?: string;
  /** Another team member's session, seen through a team grant: whose it is (their email), and the team's name. */
  owner?: string;
  team?: string;
  stateAt?: string;
}

/** Unique on one machine, even when two accounts have the same native id. */
export type SessionKey = Pick<SessionInfo, 'agent' | 'account' | 'nativeId'>;

// A transcript line, sf's cache and a row from the cloud hold whatever was written
// there: by an agent's next version, by a teammate, by anything. What follows keeps
// one odd value from taking a whole list down.

/** A value only if it is text. */
export const asText = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** A time only if it reads as one: the lists sort by it and say how long ago it was. */
export const asTime = (v: unknown): string | undefined => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : undefined);

const INFO_TEXT = ['partOf', 'cwd', 'gitBranch', 'title', 'lastMessage', 'machine', 'remoteId', 'machineId', 'state', 'owner', 'team'] as const;
const INFO_TIMES = ['createdAt', 'syncedAt', 'stateAt'] as const;

/**
 * A session as the lists can show it, or undefined for one they can't: a field
 * that is not what its name promises is left out, and without what tells
 * sessions apart there is no session. One that is as it should be comes back as it is.
 */
export function soundInfo(x: any): SessionInfo | undefined {
  if (!x || typeof x !== 'object' || !isSource(x.agent) || !asText(x.nativeId) || typeof x.account !== 'string' || !asText(x.path) || !asTime(x.updatedAt)) return undefined;
  const odd: string[] = [
    ...INFO_TEXT.filter((k) => x[k] !== undefined && typeof x[k] !== 'string'),
    ...INFO_TIMES.filter((k) => x[k] !== undefined && !asTime(x[k])),
  ];
  const sized = Number.isFinite(x.sizeBytes);
  if (!odd.length && sized) return x;
  const out = { ...x, sizeBytes: sized ? x.sizeBytes : 0 };
  for (const k of odd) delete out[k];
  return out;
}

/** An event as a conversation can show it, or undefined; a time that is none is left out. */
export function soundEvent(e: any): SfEvent | undefined {
  const ok =
    e?.kind === 'message' ? (e.role === 'user' || e.role === 'assistant') && typeof e.text === 'string'
    : e?.kind === 'reasoning' ? typeof e.text === 'string'
    : e?.kind === 'tool_call' ? typeof e.id === 'string' && typeof e.name === 'string'
    : e?.kind === 'tool_result' ? typeof e.callId === 'string' && typeof e.output === 'string'
    : false;
  if (!ok) return undefined;
  if (e.ts === undefined || typeof e.ts === 'string') return e;
  const { ts: _, ...rest } = e;
  return rest;
}
