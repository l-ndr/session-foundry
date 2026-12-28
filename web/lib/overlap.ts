// Where two people's agents may be changing the same thing: the same branch
// in the last day, or the same folder while both are at it. Only a hint, from
// what sessions already say about themselves.

import { repoOf, stateOf } from './format.ts';
import type { Session } from './sf';

export interface Overlap { repo: string; branch: string | null; sessions: Session[] }

const DAY = 24 * 3600_000;
const SHARED = new Set(['', 'main', 'master', 'develop', 'HEAD']); // everyone is on these, which says nothing

export function overlaps(sessions: Session[], me: string, now = Date.now()): Overlap[] {
  const people = (list: Session[]) => new Set(list.map((s) => s.owner ?? me)).size;
  const by = (list: Session[], key: (s: Session) => string) => {
    const m = new Map<string, Session[]>();
    for (const s of list) {
      const k = key(s);
      if (!k) continue;
      const group = m.get(k) ?? [];
      group.push(s);
      m.set(k, group);
    }
    return [...m.values()].filter((l) => people(l) > 1);
  };
  const active = (s: Session) => stateOf(s.state).group !== 'done';
  const recent = sessions.filter((s) => active(s) || now - Date.parse(s.updated_at) < DAY);
  return by(recent, (s) => repoOf(s.folder).toLowerCase()).flatMap((repo) => {
    const branches = by(repo.filter((s) => !SHARED.has(s.branch ?? '')), (s) => s.branch!);
    if (branches.length) return branches.map((l) => ({ repo: repoOf(l[0].folder), branch: l[0].branch, sessions: l }));
    const now = repo.filter(active);
    return people(now) > 1 ? [{ repo: repoOf(now[0].folder), branch: null, sessions: now }] : [];
  });
}

/** dan@example.com is Dan: how a person is called where there is no name to show. */
export const personName = (email: string) => {
  const n = email.split('@')[0].split(/[._+-]/)[0];
  return n.charAt(0).toUpperCase() + n.slice(1);
};
