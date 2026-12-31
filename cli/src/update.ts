import { spawn, spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { refreshAgents } from './remote/switch.js';
import { connect } from './sync/connect.js';
import { NEEDS_NATIVE, nativeCheck, runnerFile } from './sync/daemon.js';
import type { Discovery } from '../../api/types.js';
import { fetchWithin } from './sync/http.js';
import { PACKAGE_NAME, setupCommand } from './sync/provider.js';
import { cliFile, oldNode, PACKAGE_ROOT, stripControl } from './util.js';

/**
 * sf upgrade: updates this machine's sf the way it was installed (a git
 * checkout, for working on sf, or a global npm install), then has the new
 * build finish the job, since the hooks and the daemon must come from the new
 * code. The provider has its own setup program; this only says when it is behind. It refuses rather than touch a
 * checkout with changes or on another branch.
 */

const BRANCH = 'main';

/** What an update changed, as the person reads it: commits or versions. */
export interface Updated {
  from: string;
  to: string;
}

function run(cmd: string, args: string[], cwd: string, o: SpawnSyncOptions = {}): string {
  // npm is a .cmd script on Windows, which only starts through a shell.
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' && cmd === 'npm', ...o });
  if (r.error) throw new Error(`${cmd} ${args.join(' ')}: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed${r.stderr ? `: ${String(r.stderr).trim().split('\n').slice(-3).join(' ')}` : ''}`);
  return String(r.stdout ?? '').trim();
}

/** Output goes to the terminal, or with the rest of the log when sf updates itself in the background. */
const loud = (): SpawnSyncOptions => ({ stdio: ['ignore', 'inherit', 'inherit'] });

/**
 * Brings sf up to date, however it was installed. Returns what changed, or
 * undefined when there was nothing new,
 * so the caller goes straight on with the build it is.
 */
export function updateSelf(log: (s: string) => void, dir = PACKAGE_ROOT): Updated | undefined {
  if (existsSync(path.join(dir, '.git'))) return updateCheckout(log, dir);
  return updatePackage(log, dir);
}

/** A git checkout (README's install from source): pull main and rebuild. */
export function updateCheckout(log: (s: string) => void, dir = PACKAGE_ROOT): Updated | undefined {
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], dir);
  if (branch !== BRANCH) throw new Error(`sf's checkout (${dir}) is on ${branch}, not ${BRANCH}. Run git switch ${BRANCH} there, then this again.`);
  if (run('git', ['status', '--porcelain', '--untracked-files=no'], dir)) {
    throw new Error(`sf's checkout (${dir}) has local changes. Commit or stash them, then run this again.`);
  }
  // Kept until the build is done: one that failed after the pull is made again by the next
  // sf upgrade, which would otherwise find nothing new and call the old build up to date.
  const pending = path.resolve(dir, run('git', ['rev-parse', '--git-path', 'sf-updating-from'], dir));
  const before = existsSync(pending) ? readFileSync(pending, 'utf8').trim() : run('git', ['rev-parse', 'HEAD'], dir);
  writeFileSync(pending, before);
  run('git', ['pull', '--ff-only', '--quiet'], dir);
  const after = run('git', ['rev-parse', 'HEAD'], dir);
  if (before === after) {
    rmSync(pending, { force: true });
    log('sf is up to date.');
    return undefined;
  }
  log(`Updating sf (${before.slice(0, 7)} -> ${after.slice(0, 7)}): npm ci, build, native program...`);
  run('npm', ['ci', '--no-audit', '--no-fund'], dir, loud());
  run('npm', ['run', 'build'], dir, loud());
  run('npm', ['run', 'native'], dir, loud());
  rmSync(pending, { force: true });
  return { from: before.slice(0, 7), to: after.slice(0, 7) };
}

/**
 * A global npm install: the newest published version, then its native
 * program if the package didn't bring one for this system. An install inside
 * some project's node_modules belongs to that project, so it is left alone.
 */
export function updatePackage(log: (s: string) => void, dir = PACKAGE_ROOT, npm = run): Updated | undefined {
  let pkg: { name?: string; version?: string };
  try {
    pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch {
    pkg = {};
  }
  const root = (() => {
    try {
      return realpathSync(npm('npm', ['root', '-g'], dir));
    } catch {
      return undefined;
    }
  })();
  if (!pkg.name || !pkg.version || !root || path.relative(root, realpathSync(dir)) !== pkg.name) {
    throw new Error(`sf in ${dir} is neither a git checkout nor installed with npm install -g, so it can't update itself. Update it the way you installed it, then run ${daemonInstalled() ? 'sf sync on and ' : ''}sf remote on again.`);
  }
  const latest = npm('npm', ['view', pkg.name, 'version'], dir);
  // The package carries the native program for the systems it was built for; others download
  // theirs, after an update or when the last one couldn't.
  const native = () => {
    const getter = path.join(dir, 'cli', 'native', 'get.mjs');
    if (existsSync(getter)) npm(process.execPath, [getter, '--if-missing'], dir, loud());
  };
  if (!latest || !newer(latest, pkg.version)) {
    native();
    log('sf is up to date.');
    return undefined;
  }
  log(`Updating sf (${pkg.version} -> ${latest}) with npm install -g...`);
  const putBack = moveRunning(dir, path.dirname(root));
  try {
    npm('npm', ['install', '-g', '--no-audit', '--no-fund', `${pkg.name}@${latest}`], dir, loud());
  } catch (err) {
    putBack();
    throw err;
  }
  native();
  return { from: pkg.version, to: latest };
}

/** Whether version a comes after b. A prerelease comes before its release, and is newer than the release before. */
export function newer(a: string, b: string): boolean {
  const [[x, xPre], [y, yPre]] = [a, b].map((v) => [v.split('-')[0], v.split('-').slice(1).join('-')]);
  const order = (p: string, q: string) => p.localeCompare(q, 'en', { numeric: true });
  return order(x, y) > 0 || (order(x, y) === 0 && (!xPre && !!yPre || (!!xPre && !!yPre && order(xPre, yPre) > 0)));
}

/**
 * Windows can't move or delete a folder with a running program in it, and the
 * listener always runs, so npm couldn't replace the package. The program can
 * be renamed while it runs: it waits outside the package, on the same drive,
 * until the next update deletes it. Returns how to undo that.
 */
function moveRunning(dir: string, npmDir: string): () => void {
  const exe = path.join(dir, 'cli', 'native', 'bin', `win32-${process.arch}`, 'sf-check.exe');
  if (process.platform !== 'win32' || !existsSync(exe)) return () => undefined;
  const prefix = '.sf-check-old-';
  for (const old of readdirSync(npmDir).filter((n) => n.startsWith(prefix))) {
    try {
      rmSync(path.join(npmDir, old), { recursive: true, force: true });
    } catch {
      // Still running; the update after this one tries again.
    }
  }
  const aside = path.join(mkdtempSync(path.join(npmDir, prefix)), 'sf-check.exe');
  renameSync(exe, aside);
  return () => {
    if (!existsSync(exe)) renameSync(aside, exe);
  };
}

/**
 * HANDOVER: an update runs the build it has just installed twice, with the lines "upgrade
 * --no-update" (finish) and "daemon install" (SF_INSTALL_IF_CHANGED set). The older version
 * is what types them, so they stay as every released version has them. They are no commands
 * for people (commands.ts), who have sf upgrade.
 *
 * The build that is there now, new or not, puts the hooks and the skill right and
 * looks whether the provider is behind. With capture, what it printed
 * comes back too, to report to the machine that asked.
 */
export function finishUpgrade(o: { capture?: boolean } = {}): { code: number; output: string } {
  const r = spawnSync(process.execPath, [cliFile(), 'upgrade', '--no-update'], { stdio: o.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8' });
  const output = o.capture ? `${r.stdout ?? ''}${r.stderr ?? ''}` : '';
  process.stdout.write(output);
  return { code: r.status ?? 1, output };
}

const out = (s: string) => process.stdout.write(s + '\n');

/** sf upgrade. Up to date or not, it then puts right what sf set up here, so it is the repair too. */
export async function upgrade(): Promise<void> {
  updateSelf(out);
  const { code } = finishUpgrade();
  process.exitCode = reinstallDaemon() || code;
}

/** The new build's part (HANDOVER). */
export async function finish(): Promise<void> {
  // What it prints goes back to the machine that asked, where one did; it runs on the service's Node then.
  for (const todo of [refreshAgents(), oldNode()]) if (todo) out(todo);
  const conn = connect();
  if (!conn) return;
  try {
    const old = await providerUpdate(await conn.api.about());
    if (old) out(`${old.label}. ${old.fix}`);
  } catch (err) {
    out(`Could not check the provider: ${(err as Error).message}`);
  }
}

const REGISTRY = 'https://registry.npmjs.org';

/**
 * Whether the package that set the provider up has a newer version, or takes back the one it runs: that is how
 * its makers announce a security fix (npm deprecate). sf keeps no list of providers or versions; npm is asked about the
 * package the provider itself names, and told nothing else. One that names none is not for its people to update.
 * Without an answer nothing is said.
 */
export async function providerUpdate({ package: pkg, version }: Pick<Discovery, 'package' | 'version'>, fetchImpl: typeof fetch = fetchWithin(5000, 5000, 0)): Promise<{ label: string; fix: string } | undefined> {
  if (!pkg || !PACKAGE_NAME.test(pkg) || !/^\d+\.\d+\.\d+[\w.-]*$/.test(version)) return undefined;
  const about = async (v: string): Promise<{ version?: unknown; deprecated?: unknown } | undefined> => {
    try {
      const res = await fetchImpl(`${REGISTRY}/${pkg.replace('/', '%2f')}/${v}`);
      return res.ok ? ((await res.json()) as object) : undefined;
    } catch {
      return undefined;
    }
  };
  const [latest, now] = await Promise.all([about('latest'), about(version)]);
  const fix = `Run ${setupCommand(pkg)} in a terminal, on one machine`;
  if (typeof now?.deprecated === 'string' && now.deprecated) return { label: `Your provider runs ${pkg} ${version}, which must not be used any more: ${stripControl(now.deprecated).slice(0, 300)}`, fix };
  if (typeof latest?.version === 'string' && newer(latest.version, version)) return { label: `Your provider runs ${pkg} ${version}, and ${stripControl(latest.version)} is out`, fix };
}

const daemonInstalled = () => existsSync(runnerFile());

/** Throws when the daemon is set up here but its native program can't run, so an upgrade never reports that as done. */
export function checkDaemon(): void {
  if (daemonInstalled() && !nativeCheck()) throw new Error(NEEDS_NATIVE);
}

/**
 * Sets the daemon up again where its service differs from what this build
 * writes or doesn't run, whether or not sf was updated just now: one that failed the last
 * time is put right by the next sf upgrade. Only there, because reloading it
 * ends the run in progress, and with it any session hosted here. Last, because
 * when sf updates itself for another machine this run is one of them.
 */
export function reinstallDaemon(o: { detached?: boolean } = {}): number {
  if (!daemonInstalled()) return 0;
  const args = [cliFile(), 'daemon', 'install'];
  const env = { ...process.env, SF_INSTALL_IF_CHANGED: '1' };
  if (o.detached) {
    // Run by the service for another machine, this process is part of the service's
    // run, which reloading the service stops (launchd ends the run's whole process
    // group): in a group of its own, the install outlives that and loads the new
    // service, and the update ends with its own exit code instead of a signal.
    const child = spawn(process.execPath, args, { detached: true, stdio: 'inherit', windowsHide: true, env });
    child.on('error', () => undefined);
    child.unref();
    return 0;
  }
  return spawnSync(process.execPath, args, { stdio: 'inherit', env }).status ?? 1;
}
