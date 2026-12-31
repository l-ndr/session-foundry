// Starts the web app on this computer: npm start. It needs no settings. The
// provider is the one sf is signed in to here, whose address is in sf's own
// file. It builds the app the first
// time and after a change, and only this computer can open it: at 127.0.0.1, by
// number, since where the name localhost means ::1 first, whatever listens there
// would get the sign-in link.
//   npm start            npm run dev (while working on it)            npm run demo (sample sessions)

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
const mode = process.argv[2];
const port = process.env.PORT || '3000';

function stop(why) {
  console.error(why);
  process.exit(1);
}

/** Where sf keeps its state (sfStateDir in cli/src/util.ts). */
function sfState() {
  if (process.env.SF_STATE_DIR) return process.env.SF_STATE_DIR;
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'session-foundry');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'session-foundry');
  return path.join(process.env.XDG_STATE_HOME || path.join(home, '.local', 'state'), 'session-foundry');
}

/** Where the provider answers, as loadProvider in cli/src/sync/provider.ts finds it. */
function provider() {
  const read = (file) => {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return undefined; // not signed in here, or not that way
    }
  };
  let address = process.env.SF_PROVIDER || read(path.join(sfState(), 'provider.json'))?.address;
  if (!address) {
    // A machine that signed in before providers had addresses.
    const known = read(path.join(here, '..', 'cli', 'src', 'sync', 'known.json'));
    const saved = known && read(path.join(sfState(), known.settings));
    address = saved?.address ?? (saved?.url && saved.url.replace(/\/+$/, '') + known.path);
  }
  if (!address) stop('sf is not signed in on this computer. Run sf setup to set up a provider of your own, or sf login <address> to join one, then npm start again.\nTo look around with sample sessions: npm run demo');
  return { SF_PROVIDER: address };
}

/** When the newest file of the app changed. */
function newest(at) {
  const s = statSync(at);
  return s.isDirectory() ? Math.max(s.mtimeMs, ...readdirSync(at).map((f) => newest(path.join(at, f)))) : s.mtimeMs;
}

const bin = path.join(here, 'node_modules', 'next', 'dist', 'bin', 'next');
if (!existsSync(bin)) stop('Run npm install in this folder first.');
const settings = mode === 'demo' ? { SF_DEMO: process.env.SF_DEMO || '1' } : provider();
const run = { cwd: here, stdio: 'inherit', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', ...settings } };

if (!mode) {
  // The build has the provider's address in it, so another provider is another build.
  const stamp = path.join(here, '.next', 'sf-start.json');
  const parts = ['app', 'components', 'edition', 'lib', 'public', 'next.config.ts', 'proxy.ts', 'package-lock.json'];
  const want = JSON.stringify([settings, Math.max(...parts.map((p) => newest(path.join(here, p))))]);
  if (!existsSync(stamp) || readFileSync(stamp, 'utf8') !== want) {
    console.log('Building the app. This takes a minute, the first time and after an update.');
    if (spawnSync(process.execPath, [bin, 'build'], run).status !== 0) process.exit(1);
    writeFileSync(stamp, want);
  }
}

/**
 * A link that signs this computer's browser in, from the sf that is signed in
 * here, so nobody waits for an email. Without one (no network, or sf
 * isn't signed in), the sign-in page still sends codes.
 */
function signInLink() {
  const built = path.join(here, '..', 'dist', 'cli', 'src', 'cli.js');
  const [cmd, first] = existsSync(built) ? [process.execPath, [built]] : ['sf', []];
  // npm's sf is a .cmd on Windows, which only starts through a shell.
  const r = spawnSync(cmd, [...first, 'login', '--web', `http://127.0.0.1:${Number(port)}`], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32' && cmd === 'sf' });
  return r.status === 0 && /^http:\/\/127\.0\.0\.1:\S+$/.test(r.stdout.trim()) ? r.stdout.trim() : undefined;
}

const link = mode === 'demo' ? undefined : signInLink();
console.log(`\nOpen http://127.0.0.1:${port}   (Ctrl-C stops it)`);
if (link) console.log(`\nNot signed in there yet? Open this instead. It works once, and only for a few minutes:\n${link}`);
console.log('');
const app = spawn(process.execPath, [bin, mode ? 'dev' : 'start', '-H', '127.0.0.1', '-p', port], run);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => app.kill(signal));
app.on('exit', (code) => process.exit(code ?? 0));
