// What a machine needs to join this site's Supabase project: its address and
// the publishable key (public by design), and the commands and agent prompts
// built from them. sf machines add prints the same in a terminal.

import { SUPABASE_KEY, SUPABASE_URL } from './supabase';

export const REPO = 'https://github.com/l-ndr/session-foundry';
export const DOCS = 'https://l-ndr.github.io/session-foundry';
/** The placeholder shows in the demo, which has no project. */
export const PROJECT_URL = SUPABASE_URL || 'https://<project-ref>.supabase.co';

export const INSTALL = 'npm install -g session-foundry';
const START = `Set up Session Foundry (sf) on this machine: run ${INSTALL} (it needs Node 22 or newer), then follow session-foundry/.agents/skills/sf-setup/SKILL.md in the folder that npm root -g prints.`;

/** With this project named, for whoever has no website to join through (loginCommand in edition/ is what the app shows). */
export const projectLogin = `sf login --url ${PROJECT_URL} --anon-key ${SUPABASE_KEY || '<publishable key>'}`;

/** For an agent on the new machine: it does everything but the signing in. */
export const setupPrompt = (first: boolean, login: string) => `${START} ${first ? "My project is already set up, so don't run sf-setup." : "Another machine is already set up, so this one joins it with sf login; don't run sf-setup."} Do everything you can yourself, and stop only for the steps that are mine.

When you get to signing in, give me this command to run in my own terminal. It asks for the code I got on the website${first ? ', then I choose my passphrase' : ' and my passphrase'}. I type them there, never in this chat:

${login}${first ? `

Then install the daemon (sf daemon install) and add the sf MCP server to my agent CLIs.` : ''}`;
