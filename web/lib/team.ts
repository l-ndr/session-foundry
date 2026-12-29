// Teams, through sf's own database functions (setup/supabase/schema.sql,
// sf_permission_*), the ones `sf team` calls. They
// decide who may do what and write the team's log; nothing is decided here,
// and a refusal comes back as its own words.

import 'server-only';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { mayStartTeam } from '@/edition';
import { DEMO } from './demo';
import { demoTeam } from './demo-team';
import type { Access } from './access';
import { rpc, TeamError } from './rpc';
import { me } from './sf';
import { allRows } from './pages';
import { supabase } from './supabase';

export interface Teams {
  teams: { team: string; roles: string[] | null }[];
  invites: { team: string; until: string }[];
}
export interface Team {
  team: string;
  base_role: string;
  invite_domain: string | null;
  /** Whether this person sees everyone's access (members and all grants), or only their own. */
  full: boolean;
  members: { email: string; joined: string | null; groups: string[] | null }[] | null;
  groups: { name: string; parent: string | null }[] | null;
  roles: { name: string; description: string; builtin: boolean }[];
  machines: { name: string; owner: string; commands: boolean; start: boolean }[];
  projects: { name: string; repos: string[]; machines: string[]; sessions: number }[];
  /** This person's own sessions that they shared one by one. */
  shared: { session: string; title: string | null }[];
  /** who is user:<email> or group:<name>; on is team, project:<name> or group:<name>. */
  grants: { who: string; role: string; on: string; until?: string }[];
}
export interface MyMachine { id: string; name: string; team_id: string | null; team_commands: boolean; team_start: boolean }

export { TeamError };

/** The teams this person is in, and the invites waiting for them. */
export const myTeams = cache(() => rpc<Teams>('sf_permission_ls'));

/** Team shows only to people it is for: in one, invited to one, or free to start one. Everyone else has no sign of it. */
export const teamNav = cache(async () => {
  const [{ teams, invites }, mayStart] = await Promise.all([myTeams(), mayStartTeam()]);
  return { show: teams.length > 0 || invites.length > 0 || mayStart, invites: invites.length };
});

/** One team, as much of it as this person may see. Not theirs and no such team look the same. */
export const teamOf = cache(async (team: string) => {
  try {
    return await rpc<Team>('sf_permission_ls', { team_name: team });
  } catch (err) {
    if (err instanceof TeamError) notFound();
    throw err;
  }
});

/** What this person may change in the team, as the database answers it. */
export const mayIn = cache(async (team: string) => {
  const may = async (act: string) => (await rpc<{ decision: string }>('sf_permission_check', { act, res: `sfn:${team}:team` })).decision === 'ALLOW';
  const [people, projects, machines] = await Promise.all([may('sf:ManageMembers'), may('sf:ManagePolicies'), may('sf:ManageMachine')]);
  return { people, projects, machines };
});

/** Who may do what with the sessions in each shared folder, as the database answers it. */
export const accessIn = cache((team: string) => rpc<Access>('app_team_access', { team_name: team }));

/** This person's own machines, with what each shares with a team. */
export const myMachines = cache(async (): Promise<MyMachine[]> => {
  if (DEMO) return demoTeam('machines', {}) as MyMachine[];
  const { id } = await me();
  const db = await supabase();
  return allRows<MyMachine>((from, to, options) => db.from('sf_machines').select('id,name,team_id,team_commands,team_start', options)
    .eq('owner_id', id).neq('platform', 'web').is('revoked_at', null)
    .order('last_seen', { ascending: false }).order('id').range(from, to));
});

/** A change to a team. sf takes them only from someone with a machine that isn't revoked, so each names one. */
export async function change<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const machine = (await myMachines())[0]?.id;
  if (!machine) throw new TeamError('Connect a machine first: team changes need one of yours.');
  return rpc<T>(fn, { ...args, machine });
}
