import type { ReactNode } from 'react';
import { DOCS, PROVIDER, projectLogin } from '@/lib/join';

/**
 * Everything that is different between this app and sessionfoundry.ai, which is
 * the same app with plans, a public address for web agents, and its own team
 * rules. Its repository has its own copy of this folder with the same
 * exports, and takes every other folder from here. So a difference between the two goes in here,
 * and nothing else in this app mentions a plan.
 */

/** Whoever reads the app can run sf setup: it is their own provider. */
export const OWN_PROJECT = true;

export const SIGN_IN_LINE = 'Open the sign-in link that npm start shows in its terminal. Or use your sf email.';

/** Anyone the project lets in may start a team. */
export const mayStartTeam = async () => true;

/** Next to a team's name. */
export const TeamTag = (): ReactNode => null;

/** What to run on a new machine. This address is only on this computer, so the command names the provider itself. */
export const loginCommand = projectLogin;

/** Add a machine: something to show instead of the page, or above it. */
export const addMachine = async (_: { welcome?: string }): Promise<{ instead?: ReactNode; above?: ReactNode }> => ({});

/** Joining a team without a machine yet: said before "Then come back here". */
export const JOIN_NOTE = '';

/** What to send someone invited to a team. This address is only on this computer, so they join from a terminal. */
export function invitation(team: string, email: string, _site: string) {
  const text = `Install sf (${DOCS}/#install), then run these in your terminal:\n\n${projectLogin} --email ${email}\nsf team join ${team}`;
  return { copy: { label: 'Copy the steps', text }, mail: text };
}

/** Where the API for scripts is. */
export const apiAddress = (_site: string) => PROVIDER;

/** Docs: connecting the Claude app and other web agents. */
export const WebAgents = (_: { site: string }): ReactNode => null;

/** Settings: a group after Account, and rows after Download. */
export const PlanSettings = (_: { error?: string; saved?: string }): ReactNode => null;
export const DataSettings = (): ReactNode => null;

/** More for the data export, as the person whose token it is: what each line is, and what is in it. */
export async function* exportMore(_: { token: string }): AsyncGenerator<[type: string, row: object]> {}
