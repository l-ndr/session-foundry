// What a machine needs to join this site's Supabase project: its address and
// the publishable key (public by design), and the commands and agent prompts
// built from them. sf machines add prints the same in a terminal.

import { SUPABASE_KEY, SUPABASE_URL } from './supabase';

export const REPO = 'https://github.com/l-ndr/session-foundry';
export const DOCS = 'https://l-ndr.github.io/session-foundry';
/** The placeholder shows in the demo, which has no project. */
export const PROJECT_URL = SUPABASE_URL || 'https://<project-ref>.supabase.co';
const key = () => SUPABASE_KEY || '<publishable key>';

export const INSTALL = 'npm install -g session-foundry';
const START = `Set up Session Foundry (sf) on this machine: run ${INSTALL} (it needs Node 22 or newer), then follow session-foundry/.agents/skills/sf-setup/SKILL.md in the folder that npm root -g prints.`;

/** Any machine: an emailed code, then the passphrase, which the first one chooses (a pairing code from sf machines add works too). */
export const loginCommand = (email: string) => `sf login --url ${PROJECT_URL} --anon-key ${key()} --email ${email}`;

export function firstMachinePrompt(email: string) {
  return `${START} Do everything you can yourself, and stop only for the steps that are mine.

My Supabase project is already set up, so don't run sf-setup. When you get to signing in, give me this command to run in my own terminal, where I enter the emailed code and choose my passphrase (never in this chat):

${loginCommand(email)}

Then install the daemon (sf daemon install) and add the sf MCP server to my agent CLIs.`;
}

export function nextMachinePrompt(email: string) {
  return `${START} Another machine is already set up, so this one joins it with sf login; don't run sf-setup. Do everything you can yourself, and stop only for the steps that are mine.

When you get to signing in, give me this command to run in my own terminal. It asks for the pairing code from sf machines add on my other machine, which I type there, never in this chat (or I press Enter and use an emailed code and my passphrase):

${loginCommand(email)}`;
}
