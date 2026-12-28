import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { loadProject } from './sync/supabase.js';
import { PACKAGE_ROOT } from './util.js';

/**
 * How to get sf on another machine: the way this one did. Only a checkout is
 * asked for its address, since an npm install can sit inside some other
 * repository (Homebrew's own folder is one).
 */
function howToInstall(dir: string): string {
  if (!existsSync(path.join(dir, '.git'))) {
    return 'Run npm install -g session-foundry (it needs Node 22 or newer), then follow session-foundry/.agents/skills/sf-setup/SKILL.md in the folder that npm root -g prints.';
  }
  return `Clone ${repoUrl(dir)}, then follow .agents/skills/sf-setup/SKILL.md in it, from source, including npm link so that sf is on my PATH.`;
}

/** The repo's address without any login in it, for cloning it elsewhere. */
function repoUrl(dir: string): string {
  try {
    const url = execFileSync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return url.replace(/^(https?:\/\/)[^/@]*@/, '$1') || '<this repo>';
  } catch {
    return '<this repo>';
  }
}

/**
 * What to paste into Claude Code or Codex on another machine. The project URL
 * and the publishable key are not secret; everything that is gets typed by
 * the user over there.
 */
export function inviteText(dir = PACKAGE_ROOT): string {
  const cfg = loadProject();
  if (!cfg?.machineId) throw new Error('This machine is not signed in. Run sf login here first.');
  return `Set up Session Foundry (sf) on this machine.

${howToInstall(dir)} Another machine is already set up, so this one joins it with sf login; don't run sf-setup. Do everything you can yourself, and stop only for the steps that are mine.

When you get to signing in, give me this command to run in my own terminal. It asks for the pairing code my other machine showed me, which I type there, never in this chat${cfg.site ? '' : ' (or I press Enter and use my email, an emailed code and my passphrase)'}:

sf login ${cfg.site ?? `--url ${cfg.url} --anon-key ${cfg.anonKey}`}
`;
}
