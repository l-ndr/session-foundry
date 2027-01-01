// A session's record, as the provider keeps it, made into what a page shows of it. sf reads the same record
// the same way (cli/src/sync/progress.ts); the pages for one session and for Now come ready made (app_session, app_now).

import { LOCAL } from './local.ts';
import type { Progress, Session } from './sf';
import { record } from './stored.ts';

export interface Names {
  me: string;
  machines: Map<string, { name: string; platform: string }>;
  people: Record<string, string>;
  teams: Record<string, string>;
}

const doc = (stored: string | null | undefined): Record<string, any> => {
  const x = record(stored ?? null);
  return x && typeof x === 'object' ? x : {};
};
const DAY = 86_400_000;

export function summary(s: any, { me, machines, people, teams }: Names): Session {
  const [m, p] = [doc(s.meta), doc(s.progress)];
  // One left alone for a week no longer waits on its person.
  const needs = typeof p.needs === 'string' && Date.now() - Date.parse(p.moved) < 7 * DAY ? p.needs : null;
  // At work: its transcript moved, or its state says so, whichever is newer, in the last two hours; or by its state alone, in the last ten minutes.
  const [state, moved] = [Date.parse(s.state_at ?? '') || 0, Date.parse(s.progress_at ?? '') || 0];
  const last = s.state === 'waiting' ? 0 : s.state === 'running' ? Math.max(moved || Date.now() - state < 10 * 60_000 ? state : 0, moved) : s.state && state >= moved ? 0 : moved;
  const works = !needs && last > 0 && Date.now() - last < 2 * 3600_000;
  // A state written down long ago may never have been taken back.
  const over = s.state === 'running' || (s.state === 'waiting' && Date.now() - state >= 7 * DAY);
  const machine = machines.get(s.machine_id);
  const theirs = Boolean(s.owner_id) && s.owner_id !== me;
  const progress: Progress | null = works || needs ? { plan: p.plan ?? null, last: p.last ?? null, ...(needs && { needs }) } : null;
  return {
    id: s.id,
    title: m.title ?? null,
    machine: machine?.name ?? s.machine_id,
    agent: s.agent,
    account: s.account,
    folder: m.cwd ?? null,
    branch: m.gitBranch ?? null,
    state: needs ? 'waiting' : works ? 'running' : over ? 'idle' : s.state ?? null,
    updated_at: s.updated_at,
    // What an add-on brought is only read, and the local provider's id means nothing to sf in a terminal.
    attach: !LOCAL && !theirs && ['claude', 'codex'].includes(s.agent) && machine && machine.platform !== 'web' ? `sf attach ${s.id}` : null,
    ...(LOCAL && { ref: s.native_id }),
    ...(theirs && { owner: people[s.owner_id] ?? null }),
    ...(s.team_id && { team: teams[s.team_id] ?? null, project: s.project ?? null }),
    ...(progress && { progress }),
  };
}
