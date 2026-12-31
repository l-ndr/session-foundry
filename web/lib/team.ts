// Teams, through the provider's operations that `sf team` calls (team_*). They
// decide who may do what and write the team's log; nothing is decided here,
// and a refusal comes back as its own words.

import 'server-only';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { mayStartTeam } from '@/edition';
import { DEMO } from './demo';
import { demoTeam } from './demo-team';
import type { Access } from './access';
import { has, saidNo } from './provider';
import { ask, mine } from './sf';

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

export class TeamError extends Error {}

async function team<T>(op: string, args: object = {}): Promise<T> {
  if (DEMO) return demoTeam(op, args as Record<string, unknown>) as T;
  return ask<T>(op, args).catch((err) => {
    throw saidNo(err) ? new TeamError(err.message) : err;
  });
}

/** The teams this person is in, and the invites waiting for them. */
export const myTeams = cache(async () => (DEMO || await has('team') ? team<Teams>('team') : { teams: [], invites: [] }));

/** Team shows only to people it is for: in one, invited to one, or free to start one. Everyone else has no sign of it. */
export const teamNav = cache(async () => {
  if (!DEMO && !await has('team')) return { show: false, invites: 0 };
  const { teams, invites } = await myTeams();
  return { show: teams.length > 0 || invites.length > 0 || await mayStartTeam(), invites: invites.length };
});

/** One team, as much of it as this person may see. Not theirs and no such team look the same. */
export const teamOf = cache(async (name: string) => {
  try {
    return await team<Team>('team', { team: name });
  } catch (err) {
    if (err instanceof TeamError) notFound();
    throw err;
  }
});

/** What this person may change in the team, as the provider answers it. */
export const mayIn = cache(async (name: string) => {
  const may = async (action: string) => (await team<{ decision: string }>('team_check', { action, resource: `sfn:${name}:team` })).decision === 'ALLOW';
  const [people, projects, machines] = await Promise.all([may('sf:ManageMembers'), may('sf:ManagePolicies'), may('sf:ManageMachine')]);
  return { people, projects, machines };
});

/** Who may do what with the sessions in each shared folder, as the provider answers it. */
export const accessIn = cache((name: string) => team<Access>('team', { team: name, access: true }));

/** This person's own machines, with what each shares with a team. */
export const myMachines = cache(async (): Promise<MyMachine[]> => (DEMO ? demoTeam('machines', {}) as MyMachine[]
  : (await mine()).map((m) => ({ id: m.id, name: m.name, team_id: m.team_id ?? null, team_commands: Boolean(m.team_commands), team_start: Boolean(m.team_start) }))));

/** A change to a team. sf takes them only from someone with a machine that isn't revoked, so each names one. */
export async function change<T>(op: string, args: Record<string, unknown>): Promise<T> {
  const machine = (await myMachines())[0]?.id;
  if (!machine) throw new TeamError('Connect a machine first: team changes need one of yours.');
  return team<T>(op, { ...args, machine });
}
