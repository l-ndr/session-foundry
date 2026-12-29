'use server';

import { redirect, unstable_rethrow } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { change, TeamError, teamOf } from '@/lib/team';

// Each form on the Team pages: one change through sf's database functions,
// then back to the page with what came of it. They check the person's access
// again themselves, so a form that shouldn't have been shown changes nothing.

const text = (form: FormData, name: string) => String(form.get(name) ?? '').trim();
const list = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);

async function run(back: string, done: string, work: () => Promise<unknown>, next = back): Promise<never> {
  try {
    await work();
  } catch (err) {
    unstable_rethrow(err);
    if (!(err instanceof TeamError)) throw err;
    redirect(`${back}?error=${encodeURIComponent(err.message)}`);
  }
  revalidatePath('/app', 'layout');
  redirect(`${next}?done=${done}`);
}
const page = (team: string, tab = '') => `/app/team/${encodeURIComponent(team)}${tab}`;

export async function makeTeam(form: FormData) {
  const name = text(form, 'name').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  if (!name) redirect(`/app/team?error=${encodeURIComponent('Give the team a name in letters or digits.')}`);
  await run('/app/team', 'made', async () => {
    const out = await change<{ created?: boolean }>('sf_permission_team', { team_name: name });
    if (out.created === false) throw new TeamError(`You already have a team called ${name}.`);
  }, page(name, '/shared'));
}

export async function join(form: FormData) {
  const team = text(form, 'team');
  await run(`/app/join/${encodeURIComponent(team)}`, 'joined', () => change('sf_permission_member', { team_name: team, who: 'me' }), page(team));
}

export async function invite(form: FormData) {
  const team = text(form, 'team');
  const who = text(form, 'email');
  // "me" is how sf accepts one's own invite, so only an address gets through here.
  if (!who.includes('@')) redirect(`${page(team, '/people')}?error=${encodeURIComponent('Give their email address.')}`);
  await run(page(team, '/people'), 'invited', async () => {
    await change('sf_permission_member', { team_name: team, who });
    const role = text(form, 'role');
    if (role) await change('sf_permission_grant', { team_name: team, who, role_name: role, on_scope: 'team' });
  });
}

/** The person's one role on the whole team: gives the new one, then takes back the others. */
export async function setRole(form: FormData) {
  const team = text(form, 'team');
  const who = text(form, 'who');
  const role = text(form, 'role');
  await run(page(team, '/people'), 'saved', async () => {
    const had = (await teamOf(team)).grants.filter((g) => g.who === `user:${who}` && g.on === 'team').map((g) => g.role);
    if (role && !had.includes(role)) await change('sf_permission_grant', { team_name: team, who, role_name: role, on_scope: 'team' });
    for (const old of had) if (old !== role) await change('sf_permission_grant', { team_name: team, who, role_name: old, on_scope: 'team', undo: true });
  });
}

export async function removeMember(form: FormData) {
  const team = text(form, 'team');
  await run(page(team, '/people'), 'removed', () => change('sf_permission_member_rm', { team_name: team, who: text(form, 'who') }));
}

/** Leaving a team, or saying no to an invite. */
export async function leave(form: FormData) {
  await run('/app/team', 'left', () => change('sf_permission_member_rm', { team_name: text(form, 'team'), who: 'me' }));
}

export async function grant(form: FormData) {
  const team = text(form, 'team');
  const days = Number(text(form, 'days'));
  await run(page(team, '/people'), 'saved', () => change('sf_permission_grant', {
    team_name: team, who: text(form, 'who'), role_name: text(form, 'role'), on_scope: text(form, 'on'),
    ...(days > 0 && { until: new Date(Date.now() + days * 86400_000).toISOString() }),
  }));
}

export async function takeBack(form: FormData) {
  const team = text(form, 'team');
  await run(page(team, '/people'), 'saved', () => change('sf_permission_grant', { team_name: team, who: text(form, 'who'), role_name: text(form, 'role'), on_scope: text(form, 'on'), undo: true }));
}

export async function putProject(form: FormData) {
  const team = text(form, 'team');
  const repos = list(text(form, 'repos'));
  const name = text(form, 'name').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  if (!name || !repos.length) redirect(`${page(team, '/shared')}?error=${encodeURIComponent('Give the project a name and at least one folder.')}`);
  await run(page(team, '/shared'), 'saved', async () => {
    // The database replaces a project of the same name, so an existing one is never overwritten from this form.
    if ((await teamOf(team)).projects.some((p) => p.name === name)) throw new TeamError(`There is already a project called ${name}. Remove it first, or pick another name.`);
    await change('sf_permission_project', { team_name: team, project_name: name, repos, machines: [] });
  });
}

export async function removeProject(form: FormData) {
  const team = text(form, 'team');
  await run(page(team, '/shared'), 'saved', () => change('sf_permission_project_rm', { team_name: team, project_name: text(form, 'name') }));
}

/** Shares one of the person's own sessions with a team, or ends that; from the session's page or the team's. */
export async function shareSession(form: FormData) {
  const team = text(form, 'team');
  const session = text(form, 'session');
  await run(form.has('listed') ? page(team, '/shared') : `/app/s/${encodeURIComponent(session)}`, 'saved',
    () => change('sf_permission_session', { team_name: team, session, share: !form.has('stop') }));
}

/**
 * Shares one of the person's own machines with the team, or changes what it offers teammates. An offer is all
 * this can make: the machine takes their commands once sf team put machine was run with the person's keys,
 * which no browser has. A change here is a new offer, so the machine's yes to the one before ends with it.
 */
export async function shareMachine(form: FormData) {
  const team = text(form, 'team');
  await run(page(team, '/shared'), 'saved', () => change('sf_permission_machine', {
    team_name: team, machine_name: text(form, 'name'), join_team: true, commands: form.has('commands'), start: form.has('start'),
  }));
}

export async function unshareMachine(form: FormData) {
  const team = text(form, 'team');
  await run(page(team, '/shared'), 'saved', () => change('sf_permission_machine', { team_name: team, machine_name: text(form, 'name'), join_team: false }));
}
