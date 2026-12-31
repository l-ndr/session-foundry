import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import type { Fetch } from './sync/api.js';
import { fetchWithin } from './sync/http.js';

/** What sf asks of npm: the program, and the registry about one package. */

export const REGISTRY = 'https://registry.npmjs.org';

/** The name of a package on npm, and nothing else that could be said in its place. */
export const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,100}$/;
export const VERSION_NUMBER = /^\d+\.\d+\.\d+[\w.+-]*$/;

/** What the registry says of one version of a package, as far as sf reads it. All of it is someone's text. */
export interface OnNpm {
  version?: unknown;
  deprecated?: unknown;
  dist?: { integrity?: unknown };
  _npmUser?: { name?: unknown };
  maintainers?: { name?: unknown }[];
}

const slow = () => fetchWithin(5000, 0);

export async function askNpm(route: string, fetchImpl: Fetch = slow()): Promise<unknown> {
  const res = await fetchImpl(`${REGISTRY}/${route}`);
  if (!res.ok) throw new Error(`npm answered ${res.status}`);
  return res.json();
}

/** One version (or a tag, such as latest), or undefined without an answer. */
export const onNpm = (pkg: string, version: string, fetchImpl?: Fetch) => askNpm(`${pkg.replaceAll('/', '%2f')}/${version}`, fetchImpl).then((a) => a as OnNpm, () => undefined);

/** Runs a program to its end; what it said last is the error when it fails. */
export function run(cmd: string, args: string[], cwd: string, o: SpawnSyncOptions = {}): string {
  // npm is a .cmd script on Windows, which only starts through a shell: never anyone's text in its arguments.
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' && cmd === 'npm', ...o });
  if (r.error) throw new Error(`${cmd} ${args.join(' ')}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed${r.stderr ? `: ${String(r.stderr).trim().split('\n').slice(-3).join(' ')}` : ''}`);
  return String(r.stdout ?? '').trim();
}
