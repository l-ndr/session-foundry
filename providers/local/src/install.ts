/**
 * The web app (web/), the same one people run on a provider elsewhere, made in sf's state folder the first time and
 * after an update, from its lockfile, so npm checks each download against that.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT } from '../../root.js';

const WEB = path.join(ROOT, 'web');
/** The app without its tests, notes and way to start on a Supabase project. */
const WEB_PARTS = ['app', 'components', 'edition', 'lib', 'public', 'next.config.ts', 'proxy.ts', 'tsconfig.json', 'package.json', 'package-lock.json'];

/** One step of the setup. `what` names it when it fails. */
function run(what: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((ok, fail) => {
    // npm is a .cmd script on Windows, which only starts through a shell. Nothing here is anyone's text.
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' && cmd === 'npm' });
    let said = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (said = (said + d).slice(-4000)));
    child.on('error', (err) => fail(new Error(`${what} did not start: ${err.message}`)));
    child.on('close', (code) => (code === 0 ? ok() : fail(new Error(`${what} failed:\n${said.trim()}`))));
  });
}

/** Adds every file under these to one hash: another content is another build. */
function hashOf(root: string, parts: string[]): string {
  const hash = createHash('sha256').update(process.version);
  const add = (rel: string) => {
    const at = path.join(root, rel);
    if (statSync(at).isDirectory()) for (const f of readdirSync(at).sort()) add(path.join(rel, f));
    else hash.update(`\0${rel}\0`).update(readFileSync(at));
  };
  parts.forEach(add);
  return hash.digest('hex').slice(0, 12);
}

/**
 * Makes `<root>/<name>-<hash>` with `make`, unless it is there, and only then removes the one of before, so a
 * build that fails takes nothing away. It gets its name only once it is whole, so one that was stopped halfway
 * is made again.
 */
export async function once(root: string, name: string, hash: string, make: (dir: string) => Promise<string>): Promise<string> {
  const done = path.join(root, `${name}-${hash}`);
  if (!existsSync(done)) {
    const dir = path.join(root, `${name}-making`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    renameSync(await make(dir), done);
  }
  for (const f of readdirSync(root)) if (f.startsWith(`${name}-`) && path.join(root, f) !== done) rmSync(path.join(root, f), { recursive: true, force: true });
  return done;
}

/** The packages a lockfile names. npm downloads them, which is all that needs the network once the provider is installed. */
const install = (dir: string) => run('npm ci', 'npm', ['ci', '--no-audit', '--no-fund', '--no-update-notifier', '--ignore-scripts'], dir).catch((err: Error) => {
  throw new Error(`${err.message}\nThe web app's packages are downloaded the first time and once after an update. If this computer is offline, try again when it is online.`);
});

/** Whether the next webApp takes a minute. */
export const webAppIsReady = (root: string) => existsSync(path.join(root, `web-${hashOf(WEB, WEB_PARTS)}`));

/** The web app, built, with only the packages it runs with; gives the file that starts it. */
export async function webApp(root: string): Promise<string> {
  const dir = await once(root, 'web', hashOf(WEB, WEB_PARTS), async (dir) => {
    for (const f of WEB_PARTS) cpSync(path.join(WEB, f), path.join(dir, f), { recursive: true });
    await install(dir);
    const env = { ...process.env, SF_LOCAL_URL: 'build', NEXT_TELEMETRY_DISABLED: '1', NODE_ENV: 'production' };
    await run('Building the web app', process.execPath, [path.join('node_modules', 'next', 'dist', 'bin', 'next'), 'build'], dir, env as NodeJS.ProcessEnv);
    const built = path.join(dir, '.next', 'standalone');
    // Next.js leaves these two for a file server; there is none here.
    cpSync(path.join(dir, '.next', 'static'), path.join(built, '.next', 'static'), { recursive: true });
    cpSync(path.join(dir, 'public'), path.join(built, 'public'), { recursive: true });
    writeFileSync(path.join(built, 'README'), 'Made by sf setup --provider local, which makes it again when it is gone.\n');
    return built;
  });
  return path.join(dir, 'server.js');
}
