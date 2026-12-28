// What a machine needs to join this site's Supabase project: its address, and the
// commands and agent prompts built from it. sf trust machine prints the same in a terminal.

import { SUPABASE_URL } from './supabase';

export const REPO = 'https://github.com/l-ndr/session-foundry';
export const DOCS = 'https://l-ndr.github.io/session-foundry';
/** The placeholder shows in the demo, which has no project. */
export const PROJECT_URL = SUPABASE_URL || 'https://<project-ref>.supabase.co';

export const INSTALL = 'npm install -g session-foundry';
const START = `Set up Session Foundry (sf) on this machine: run ${INSTALL} (it needs Node 22 or newer), then follow session-foundry/.agents/skills/sf-setup/SKILL.md in the folder that npm root -g prints.`;

/** With this project named, for whoever has no website to join through (loginCommand in edition/ is what the app shows). */
export const projectLogin = `sf login ${PROJECT_URL.replace(/^https:\/\//, '')}`;

/** For an agent on the new machine: it does everything but the signing in. */
export const setupPrompt = (first: boolean, login: string) => `${START} ${first ? "My project is already set up, so don't run sf-setup." : "Another machine is already set up, so this one joins it with sf login; don't run sf-setup."} Do everything you can yourself, and stop only for the steps that are mine.

When you get to signing in, give me this command to run in my own terminal. It asks for the code I got on the website${first ? ', then shows a recovery code for me to save' : ' and my recovery code'}. Those stay in my terminal, never in this chat:

${login}`;
