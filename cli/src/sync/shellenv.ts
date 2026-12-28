import { spawnSync } from 'node:child_process';
import { nativeCheck } from './daemon.js';

/**
 * A service starts without what your shell sets up. Two things need that:
 * redaction, which removes the values of secret-looking variables from
 * uploads, and agents, which may need your PATH. So the service asks your
 * login shell for its environment, the way editors do, instead of storing a
 * copy of it (and any secrets in it) in a file. The native program does the
 * asking, for itself and for Node (cli/native/src/shellenv.rs).
 */

let loaded = false;

/** Adds your shell's variables to this process, once. Returns false when the shell gave none; the next call tries again. */
export function loadShellEnv(): boolean {
  // SF_SERVICE is set by sf daemon install; in a terminal the environment is already right. SF_SHELL_ENV says
  // that the program that started this one has asked (shellenv.rs), and the same to those started from here.
  if (loaded || process.env.SF_SHELL_ENV || !process.env.SF_SERVICE || process.platform === 'win32') return true;
  const bin = nativeCheck();
  if (!bin) return false;
  try {
    // It gives the shell a minute itself.
    const r = spawnSync(bin, ['--shell-env'], { encoding: 'utf8', timeout: 90_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 });
    if (r.status !== 0 || r.error) return false;
    const env = JSON.parse(r.stdout) as Record<string, string>;
    for (const [k, v] of Object.entries(env)) if (k === 'PATH' || process.env[k] === undefined) process.env[k] = v;
    process.env.SF_SHELL_ENV = '1';
    loaded = true;
    return true;
  } catch {
    return false;
  }
}
