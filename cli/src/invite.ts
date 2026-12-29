import { loadProject } from './sync/supabase.js';

/**
 * How another machine joins: two commands to run there, or one line for the coding agent on it,
 * which finds the rest in the sf-setup skill that comes with sf. The project URL and the
 * publishable key are not secret; the code is, and the person types it over there.
 */
export function inviteText(): string {
  const cfg = loadProject();
  if (!cfg?.machineId) throw new Error('This machine is not signed in. Run sf login here first.');
  const login = `sf login ${cfg.site ?? `--url ${cfg.url} --anon-key ${cfg.anonKey}`}`;
  return `On the new machine, in a terminal (it needs Node 22 or newer):

  npm install -g session-foundry
  ${login}

Or paste this into Claude Code or Codex there:

  Set up Session Foundry (sf) on this machine: run npm install -g session-foundry, then follow session-foundry/.agents/skills/sf-setup/SKILL.md in the folder that npm root -g prints. Another machine is set up already, so don't run sf-setup. When you get to signing in, give me this command to run in my own terminal: ${login}
`;
}
