// For CI only: installs background sync on this machine for real, and waits for
// the scheduler to run the native check twice and the work once. There is no
// sign-in, so the work says so and stops.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (!process.env.CI) throw new Error('This installs a service; it is meant for CI.');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const sf = (...args) => execFileSync(process.execPath, [path.join(root, 'dist/cli/src/cli.js'), ...args], { encoding: 'utf8' });
const { sfStateDir } = await import('../../dist/cli/src/util.js');
const { nativeCheck, serviceStatus, serviceThrottle } = await import('../../dist/cli/src/sync/daemon.js');
if (!nativeCheck()) throw new Error('the native check was not built');

const checked = path.join(sfStateDir(), 'checked');
const wait = async (what, ok, seconds) => {
  const end = Date.now() + seconds * 1000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${serviceStatus().detail}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  console.log(`ok: ${what}`);
};
console.log(sf('sync', 'on'));
try {
  await wait('the first check', () => existsSync(checked), 90);
  await wait('the work', () => /not signed in/.test(serviceStatus().detail), 60);
  // Sessions sf starts inherit the service's priority, so the real scheduler must not lower it.
  const throttle = serviceThrottle();
  if (throttle) throw new Error(throttle);
  // serviceThrottle says nothing when it can't tell, so make sure it could, here.
  if (process.platform === 'darwin') {
    const out = execFileSync('launchctl', ['print', `gui/${process.getuid()}/dev.sessionfoundry.sf`], { encoding: 'utf8' });
    const type = /spawn type = .*/.exec(out)?.[0];
    if (!/= interactive\b/.test(type ?? '')) throw new Error(`launchd: ${type ?? 'no spawn type'}`);
    console.log(`launchd: ${type}`);
  }
  if (process.platform === 'win32') {
    const out = execFileSync('schtasks', ['/Query', '/TN', 'SessionFoundry', '/XML'], { encoding: 'utf8' });
    console.log(`Task Scheduler: ${/<Priority>\d+<\/Priority>/.exec(out)?.[0] ?? 'no priority (7)'}`);
  }
  console.log('ok: the scheduler runs it at normal priority');
  const first = statSync(checked).mtimeMs;
  await wait('the next check', () => statSync(checked).mtimeMs > first, 150);
} catch (err) {
  if (process.platform === 'win32') console.log(execFileSync('schtasks', ['/Query', '/TN', 'SessionFoundry', '/V', '/FO', 'LIST'], { encoding: 'utf8' }));
  throw err;
} finally {
  const log = path.join(sfStateDir(), 'daemon.log');
  if (existsSync(log)) console.log(readFileSync(log, 'utf8'));
  console.log(sf('sync', 'off'));
}
