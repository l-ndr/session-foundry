import type { ProjectConfig } from './sync/supabase.js';

/** What a person runs to join this project, on any machine. */
export const loginCommand = (cfg: Pick<ProjectConfig, 'site' | 'url'>) => `sf login ${cfg.site ?? cfg.url.replace(/^https:\/\//, '')}`;

/**
 * How another machine joins: two commands to run there, or one line for the coding agent on it,
 * which finds the rest in the sf-setup skill that comes with sf. The address is not secret; the
 * code is, and the person types it over there.
 */
export function inviteText(cfg: Pick<ProjectConfig, 'site' | 'url'>): string {
  const login = loginCommand(cfg);
  return `On the new machine, in a terminal (it needs Node 22 or newer):

  npm install -g session-foundry
  ${login}

Or paste this into Claude Code or Codex there:

  Set up Session Foundry (sf) on this machine: run npm install -g session-foundry, then follow session-foundry/.agents/skills/sf-setup/SKILL.md in the folder that npm root -g prints. Another machine is set up already, so don't run sf-setup. When you get to signing in, give me this command to run in my own terminal: ${login}
`;
}
