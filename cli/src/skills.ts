import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { listAccounts } from './accounts.js';
import { homeDir, PACKAGE_ROOT } from './util.js';

/**
 * Makes the sf-control skill available in every folder, so any Claude Code or
 * Codex session can work with sessions on the user's machines. Only ever done
 * when asked (sf remote on), because it adds to the agents' own folders.
 */

const NAME = 'sf-control';

/**
 * The skill folders here: each Claude account's skills/ (Claude reads skills
 * per account) and ~/.agents/skills, which Codex reads for all of them.
 * Accounts may share one folder through a link, so each real folder is listed once.
 */
function skillFolders(): string[] {
  const accounts = listAccounts();
  const out = accounts.filter((a) => a.agent === 'claude').map((a) => path.join(a.dir, 'skills'));
  if (accounts.some((a) => a.agent === 'codex')) out.push(path.join(homeDir(), '.agents', 'skills'));
  const seen = new Set<string>();
  return out.filter((dir) => {
    const real = existsSync(dir) ? realpathSync(dir) : dir;
    return !seen.has(real) && Boolean(seen.add(real));
  });
}

const targets = () => skillFolders().map((dir) => path.join(dir, NAME));

const present = (p: string) => Boolean(lstatSync(p, { throwIfNoEntry: false }));

/** True for what sf put there, so nobody else's skill of that name is touched. */
function ours(target: string): boolean {
  if (lstatSync(target).isSymbolicLink() && !existsSync(target)) return true; // the repo moved
  try {
    return /^name: sf-control$/m.test(readFileSync(path.join(target, 'SKILL.md'), 'utf8'));
  } catch {
    return false;
  }
}

export function installSkills(): string[] {
  const source = path.join(PACKAGE_ROOT, '.agents', 'skills', NAME);
  const done: string[] = [];
  for (const t of targets()) {
    if (present(t)) {
      if (!ours(t)) throw new Error(`${t} exists and isn't from sf; move it away first.`);
      rmSync(t, { recursive: true, force: true });
    }
    mkdirSync(path.dirname(t), { recursive: true });
    try {
      symlinkSync(source, t, 'dir'); // stays current when the repo is updated
    } catch {
      cpSync(source, t, { recursive: true }); // Windows needs special rights for links
    }
    done.push(t);
  }
  return done;
}

export function uninstallSkills(): string[] {
  const done = targets().filter((t) => present(t) && ours(t));
  for (const t of done) rmSync(t, { recursive: true, force: true });
  return done;
}

/** Every agent here has it. */
export const skillsInstalled = () => targets().every((t) => existsSync(path.join(t, 'SKILL.md')));

/** sf put it somewhere here, so the person said yes to it. */
export const skillsWanted = () => targets().some((t) => present(t) && ours(t));
