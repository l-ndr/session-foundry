import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { AgentName } from '../model.js';
import { oneLine, sfStateDir } from '../util.js';
import type { Api } from './api.js';

/**
 * How far active sessions are, as their machines report it about once a
 * minute (cli/native/src/progress.rs): the agent's own plan, or else its latest
 * step, and when it last moved. A plan's steps are counted; nothing here
 * guesses a percentage.
 */

export interface Step {
  text: string;
  state: 'done' | 'doing' | 'todo';
}

export interface Progress {
  plan?: Step[];
  /** The latest step in a few words, when no step of a plan is being worked on. */
  last?: string;
  /** When the turn began. */
  since?: string;
  /** When it last moved, once that is long ago and its machine only confirms that it is still at work. */
  moved?: string;
  /** What it waits on its person for: a question its last turn ended in, or a prompt. `moved` is then when it asked. */
  needs?: string;
}

/** What the sf_sessions row says about a session's turn. */
export interface TurnRow {
  progress?: string | null;
  state?: string | null;
  state_at?: string | null;
  progress_at?: string | null;
}

/**
 * A turn that moved nothing for this long has ended without saying so (a closed terminal, a machine turned off).
 * While a longer command runs, its machine moves progress_at on (progress.rs CONFIRM_MS).
 */
export const ACTIVE_WITHIN_MS = 2 * 3600_000;
/** And one said to run by its state alone for this long, though its machine looks at it every minute: it was killed. */
const UNSEEN_MS = 10 * 60_000;
/** A session left alone this long no longer waits for its person (app_state in schema.sql). */
const WAITS_MS = 7 * 86_400_000;

const at = (t: string | null | undefined) => (t ? Date.parse(t) : 0);

/**
 * Since when a session last moved in the turn it is in; undefined between
 * turns. The transcript says so for every session; the state, from sf or its
 * hooks, wins when it is newer, since a stopped session's transcript just ends.
 */
export function movedAt(r: TurnRow, now = Date.now()): string | undefined {
  const [state, moved] = [at(r.state_at), at(r.progress_at)];
  const last = r.state === 'waiting' ? 0 : r.state === 'running' ? Math.max(moved || now - state < UNSEEN_MS ? state : 0, moved) : r.state && state >= moved ? 0 : moved;
  return last && now - last < ACTIVE_WITHIN_MS ? new Date(last).toISOString() : undefined;
}

/** What a session is at now: a state written down long ago may never have been taken back. */
export function stateNow(r: TurnRow, now = Date.now()): string | undefined {
  if (movedAt(r, now)) return 'running';
  return r.state === 'running' || (r.state === 'waiting' && now - at(r.state_at) >= WAITS_MS) ? 'idle' : (r.state ?? undefined);
}

/**
 * This machine's sessions at work as progress.rs last saw them, by transcript:
 * in a turn, however long its command has written nothing, or waiting on
 * something they left running, with when it last moved. `open`: only those whose agent said so itself.
 */
export function atWorkHere(o: { open?: boolean } = {}, now = Date.now()): Map<string, number> {
  return new Map(seenHere().filter(([, s]) => (o.open ? s.open : s.open || s.active) && now - at(s.sentMoved) < ACTIVE_WITHIN_MS).map(([file, s]) => [file, at(s.sentMoved)]));
}

/** What progress.rs last saw of each session here, by transcript. */
function seenHere(): [string, any][] {
  try {
    return Object.entries(JSON.parse(readFileSync(path.join(sfStateDir(), 'progress-state.json'), 'utf8')).sessions);
  } catch {
    return [];
  }
}

/** This machine's sessions that wait for their person as progress.rs last saw them, by transcript. */
export function waitsHere(now = Date.now()): Set<string> {
  return new Set(seenHere().filter(([, s]) => s.waits && now - at(s.moved) < WAITS_MS).map(([file]) => file));
}

/** The person's own sessions on other machines that wait for them, by id in the cloud: a row for each, not the list again. */
export async function waitsElsewhere(api: Api, ownMachineId: string): Promise<Set<string>> {
  const rows = await api.all('ls', { whose: 'mine', not_machine: ownMachineId, needs: true, fields: ['progress'] });
  return new Set(rows.filter((r) => parseProgress(r.progress).needs).map((r) => r.id));
}

/** The report in a row, as far as it is one; nothing when there is none, or it can't be read. */
export function parseProgress(text: string | null | undefined): Progress {
  if (!text) return {};
  try {
    const p = JSON.parse(text.replace(/^p1\./, ''));
    const out: Progress = {};
    if (Array.isArray(p.plan)) out.plan = p.plan.filter((s: any) => typeof s?.text === 'string' && ['done', 'doing', 'todo'].includes(s.state));
    for (const k of ['last', 'since', 'moved', 'needs'] as const) if (typeof p[k] === 'string') out[k] = p[k];
    if (Date.now() - at(out.moved) >= WAITS_MS) delete out.needs;
    return out;
  } catch {
    return {};
  }
}

export interface ActiveSession extends Progress {
  /** Its id in the cloud. */
  session: string;
  machineId: string;
  agent: AgentName;
  movedAt: string;
}

/** Your own sessions in a turn now, on every machine, the one that moved last first. */
export async function activeSessions(api: Api): Promise<ActiveSession[]> {
  const moved_since = new Date(Date.now() - ACTIVE_WITHIN_MS).toISOString();
  const rows = await api.all('ls', { whose: 'mine', moved_since, fields: ['machine_id', 'agent', 'state', 'state_at', 'progress', 'progress_at'] });
  const out: ActiveSession[] = [];
  for (const r of rows) {
    const moved = movedAt(r);
    // Without a turn in the transcript yet, an old report is about the turn before.
    if (!moved) continue;
    const { moved: quietSince, ...p } = r.progress_at ? parseProgress(r.progress) : {};
    out.push({ session: r.id, machineId: r.machine_id!, agent: r.agent as AgentName, movedAt: quietSince ?? moved, ...p });
  }
  return out.sort((a, b) => b.movedAt.localeCompare(a.movedAt));
}

/** Steps done, how many there are, and the one it is on. */
export function planCount(p: Progress): { done: number; total: number; now?: string } | undefined {
  if (!p.plan?.length) return undefined;
  return { done: p.plan.filter((s) => s.state === 'done').length, total: p.plan.length, now: p.plan.find((s) => s.state === 'doing')?.text };
}

/** "3 of 5 · now: write the tests", or "no plan · last: editing form.ts". */
export function progressLine(p: Progress, max = 60): string {
  const c = planCount(p);
  const step = c?.now ? `now: ${c.now}` : p.last ? `last: ${p.last}` : '';
  return [c ? `${c.done} of ${c.total}` : 'no plan', oneLine(step, max)].filter(Boolean).join(' · ');
}

const span = (ms: number) => {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 1 ? 'under 1 min' : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
};

/** A session is quiet when nothing was written for this long: a long command, or it is stuck. */
const QUIET_MS = 10 * 60_000;

/** "24 min, moved 1 min ago", or "41 min, quiet for 15 min". */
export function progressTime(p: { since?: string; movedAt: string }, now = Date.now()): string {
  const still = now - Date.parse(p.movedAt);
  const moved = still >= QUIET_MS ? `quiet for ${span(still)}` : `moved ${span(still)} ago`;
  return p.since ? `${span(now - Date.parse(p.since))}, ${moved}` : moved;
}
