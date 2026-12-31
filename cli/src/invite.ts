import type { ProviderConfig } from './sync/provider.js';

/** What a person runs to sign in to the same provider, on any machine. */
export const loginCommand = (cfg: Pick<ProviderConfig, 'site' | 'address'>) => `sf login ${cfg.site ?? cfg.address.replace(/^https:\/\//, '')}`;

/**
 * How another machine joins: two commands to run there, or one line for the coding agent on it,
 * which finds the rest in the sf-setup skill that comes with sf. The address is not secret; the
 * code is, and the person types it over there.
 */
export function inviteText(cfg: Pick<ProviderConfig, 'site' | 'address'>): string {
  const login = loginCommand(cfg);
  return `On the new machine, in a terminal (it needs Node 22 or newer):

  npm install -g session-foundry
  ${login}

Or paste this into Claude Code or Codex there:

  Set up Session Foundry (sf) on this machine: run npm install -g session-foundry, then follow session-foundry/.agents/skills/sf-setup/SKILL.md in the folder that npm root -g prints. Another machine is set up already, so set up no provider. When you get to signing in, give me this command to run in my own terminal: ${login}
`;
}
