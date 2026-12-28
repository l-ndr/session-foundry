import type { ReactNode } from 'react';
import { DOCS, PROJECT_URL, projectLogin } from '@/lib/join';

/**
 * Everything that is different between this app and sessionfoundry.ai, which is
 * the same app with plans, a public address for web agents, and its own team
 * rules. Its repository has its own copy of this folder with the same
 * exports, and takes every other folder from here. So a difference between the two goes in here,
 * and nothing else in this app mentions a plan.
 */

/** Whoever reads the app can run sf-setup: it is their own project. */
export const OWN_PROJECT = true;

export const SIGN_IN_LINE = 'Open the sign-in link that npm start shows in its terminal. Or use your sf email.';

/** Anyone the project lets in may start a team. */
export const mayStartTeam = async () => true;

/** Next to a team's name. */
export const TeamTag = (): ReactNode => null;

/** What to run on a new machine. This address is only on this computer, so the command names the project itself. */
export const loginCommand = projectLogin;

/** Add a machine: something to show instead of the page, or above it. */
export const addMachine = async (_: { welcome?: string }): Promise<{ instead?: ReactNode; above?: ReactNode }> => ({});

/** Joining a team without a machine yet: said before "Then come back here". */
export const JOIN_NOTE = '';

/** What to send someone invited to a team. This address is only on this computer, so they join from a terminal. */
export function invitation(team: string, email: string, _site: string) {
  const text = `Install sf (${DOCS}/#install), then run these in your terminal:\n\n${projectLogin} --email ${email}\nsf permission join ${team}`;
  return { copy: { label: 'Copy the steps', text }, mail: text };
}

/** Where sf's API is, for scripts. */
export const apiAddress = (_site: string) => `${PROJECT_URL}/functions/v1/sf-api`;

/** Docs: connecting the Claude app and other web agents. */
export const WebAgents = (_: { site: string }): ReactNode => null;

/** Settings: a group after Account, and rows after Download. */
export const PlanSettings = (_: { error?: string; saved?: string }): ReactNode => null;
export const DataSettings = (): ReactNode => null;

/** More tables for the data export: its type, table, columns and order. */
export const EXPORT_TABLES: readonly (readonly [string, string, string, string])[] = [];
