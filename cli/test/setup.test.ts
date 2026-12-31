import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-setup-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
const home = (process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home'));

const { inviteText } = await import('../src/invite.js');
const { allOk } = await import('../src/doctor.js');
const { syncStatus } = await import('../src/sync/status.js');
const { installSkills, skillsInstalled, uninstallSkills } = await import('../src/skills.js');
const { Api } = await import('../src/sync/api.js');
const { loadProvider, saveProvider } = await import('../src/sync/provider.js');
const { newRecovery, providerKey } = await import('../src/sync/signin.js');
const { deriveKeys, newContentKey, wrapKey } = await import('../src/sync/crypto.js');
const { ensureDeviceKey, nameTag, signWith } = await import('../src/remote/device.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { access, remove } = await import('../src/cli/trust.js');
const { fakeSupabase } = await import('./fake-supabase.js');
const { savePolicy } = await import('../src/remote/policy.js');

test('sf doctor says what is left, who does it, and what sf works without', () => {
  const find = (re: RegExp) => syncStatus().find((c) => re.test(c.label))!;
  assert.deepEqual([find(/^Sync/).ok, find(/^Sync/).who, find(/^Sync/).optional], [false, 'user', true], 'one machine alone is fine');
  assert.ok(allOk(syncStatus()));
  saveProvider({ address: 'https://sf.example.test', email: 'dev@example.com', machineId: 'm1', machineName: 'laptop' } as any);
  assert.equal(find(/Not signed in/).who, 'user');
  assert.ok(!allOk(syncStatus()));
  setSecret('content-key', Buffer.alloc(32, 7).toString('base64'));
  assert.ok(find(/^Signed in as/).ok);
  savePolicy({ enabled: true });
  assert.equal(find(/^Remote/).ok, false, 'agreeing to messages is not agreeing to new sessions');
  savePolicy({ start: true });
  assert.equal(find(/^Remote/).ok, false, 'nor to messages in terminals');
  savePolicy({ terminals: true });
  assert.equal(find(/^Remote/).ok, true);
});

/** Someone at the terminal who types these answers, one for each question. */
async function typing<T>(answers: string[], run: () => Promise<T>): Promise<{ result: T; screen: string }> {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin });
  const real = Object.getOwnPropertyDescriptor(process, 'stdin')!;
  const write = process.stdout.write;
  let screen = '';
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  process.stdout.write = ((s: string) => {
    screen += s;
    // Each question ends in a colon, or asks for Enter.
    if (/(:|saved\.) $/.test(String(s)) && answers.length) setTimeout(() => stdin.write(answers.shift() + '\r'), 5);
    return true;
  }) as typeof process.stdout.write;
  try {
    return { result: await run(), screen };
  } finally {
    process.stdout.write = write;
    Object.defineProperty(process, 'stdin', real);
  }
}

test('the first sf login makes the key, and the next ones open it with the recovery code', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  fake.tables.sf_keyring = [];
  const cfg = { address: 'https://sf.example.test' };
  const api = new Api(cfg, fake.impl);
  const first = await typing([''], () => providerKey(api));
  const [ring] = fake.tables.sf_keyring;
  const codeOn = (screen: string) => /Recovery code: ([A-Z0-9-]+)/.exec(screen)![1];
  const recovery = codeOn(first.screen);
  assert.ok(!JSON.stringify(ring).includes(first.result.toString('base64')) && !JSON.stringify(ring).includes(recovery), 'the key is stored locked');
  assert.deepEqual((await typing(['a wrong one', recovery.toLowerCase()], () => providerKey(api))).result, first.result);
  // A new recovery code: the old one, and a passphrase from an older sf, open nothing any more.
  Object.assign(ring, { owner_id: 'user-1', by_passphrase: wrapKey(first.result, 'a long enough one') });
  setSecret('content-key', first.result.toString('base64'));
  const again = await typing([''], () => newRecovery({ api, cfg, keys: undefined } as any));
  assert.equal(ring.by_passphrase, null);
  assert.notEqual(codeOn(again.screen), recovery);
  assert.deepEqual((await typing([recovery, codeOn(again.screen)], () => providerKey(api))).result, first.result);
  await assert.rejects(typing([recovery, recovery, recovery], () => providerKey(api)), /does not open/);
});

test('two machines set up at the same moment end with one key', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  const other = newContentKey();
  const theirs = 'ABCDE-FGHJK';
  // The other machine's key arrives while this one makes its own.
  const api = new Api({ address: 'https://sf.example.test' }, (async (url: any, init: any) => {
    if (String(url).endsWith('/keyring_save')) fake.tables.sf_keyring.push({ owner_id: 'user-1', by_recovery: wrapKey(other, theirs) });
    return fake.impl(url, init);
  }) as typeof fetch);
  const { result, screen } = await typing([theirs], () => providerKey(api));
  assert.match(screen, /Another machine of yours/);
  assert.doesNotMatch(screen, /Recovery code: [A-Z0-9]{5}-/);
  assert.deepEqual(result, other);
});

test('a key that may have been saved is not lost with the answer: its recovery code is shown', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  const api = new Api({ address: 'https://sf.example.test' }, (async (url: any, init: any) => {
    const said = await fake.impl(url, init);
    if (String(url).endsWith('/keyring_save')) throw new TypeError('fetch failed');
    return said;
  }) as typeof fetch);
  let screen = '';
  const write = process.stdout.write;
  process.stdout.write = ((x: string) => ((screen += x), true)) as typeof write;
  try {
    await assert.rejects(providerKey(api), /fetch failed/);
  } finally {
    process.stdout.write = write;
  }
  assert.equal(fake.tables.sf_keyring.length, 1);
  assert.match(screen, /Recovery code: [A-Z0-9]{5}-/);
});

test('a key that went missing is never replaced by a new one while there are machines', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  fake.tables.sf_keyring = [];
  fake.tables.sf_machines.push({ id: 'm1', name: 'mini' });
  await assert.rejects(providerKey(new Api({ address: 'https://sf.example.test' }, fake.impl)), /their key is gone/);
  assert.equal(fake.tables.sf_keyring.length, 0);
});

test('a chat saved before the first machine does not stand in the way of making the key', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  fake.tables.sf_keyring = [];
  fake.tables.sf_machines.push({ id: 'chats', name: 'web', platform: 'web' });
  const api = new Api({ address: 'https://sf.example.test' }, fake.impl);
  assert.equal((await typing([''], () => providerKey(api))).result.length, 32);
});

test('a value the credential store did not take is read before the older one it still has', { skip: process.platform !== 'linux' }, () => {
  const bin = mkdtempSync(path.join(tmp, 'bin-'));
  // Keeps one value, and takes no new one once there is a file called locked.
  writeFileSync(path.join(bin, 'secret-tool'), `#!/bin/sh
case "$1" in
  store) [ -e "${bin}/locked" ] && exit 1; cat > "${bin}/value" ;;
  lookup) cat "${bin}/value" ;;
esac
`, { mode: 0o755 });
  const js = `
    const { setSecret, getSecret } = await import(process.argv[1]);
    const { writeFileSync, rmSync } = await import('node:fs');
    const seen = [];
    setSecret('refresh-token', 'old'); seen.push(getSecret('refresh-token'));
    writeFileSync('${bin}/locked', '');
    setSecret('refresh-token', 'new'); seen.push(getSecret('refresh-token'));
    rmSync('${bin}/locked');
    setSecret('refresh-token', 'newest'); seen.push(getSecret('refresh-token'));
    console.log(JSON.stringify(seen));`;
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, SF_STATE_DIR: path.join(bin, 'state'), SF_CREDSTORE: '', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null' };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', js, new URL('../src/sync/credstore.js', import.meta.url).href], { env, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(r.stdout || '0'), ['old', 'new', 'newest'], r.stderr);
  assert.equal(existsSync(path.join(bin, 'state', 'secrets', 'refresh-token')), false, 'and no copy stays in a file');
});

test('npm says whether a provider has a newer version or must not be used any more; sf knows none by itself', async () => {
  const { providerUpdate } = await import('../src/update.js');
  const asked: string[] = [];
  const npm = (now: object, latest = '2.1.0') => (async (url: any, init?: any) => {
    asked.push(String(url));
    assert.equal(init, undefined, 'nothing is said of who asks');
    return Response.json(String(url).endsWith('/latest') ? { version: latest } : now);
  }) as typeof fetch;
  const at = (version: string) => ({ package: 'session-foundry-provider-acme', version });
  assert.equal(await providerUpdate(at('2.1.0'), npm({})), undefined);
  assert.deepEqual(asked, ['https://registry.npmjs.org/session-foundry-provider-acme/latest', 'https://registry.npmjs.org/session-foundry-provider-acme/2.1.0']);
  assert.deepEqual(await providerUpdate(at('2.0.9'), npm({})), { label: 'Your provider runs session-foundry-provider-acme 2.0.9, and 2.1.0 is out', fix: 'Run sf setup --provider acme in a terminal, on one machine' });
  assert.equal((await providerUpdate(at('2.0.9'), npm({ deprecated: 'Anyone could read files.\x1b[2J' })))!.label, 'Your provider runs session-foundry-provider-acme 2.0.9, which must not be used any more: Anyone could read files.');
  assert.match((await providerUpdate({ package: '@acme/sf', version: '1.0.0' }, npm({})))!.fix, /--provider @acme\/sf /);
  // One that people don't set up themselves names no package. A name that is none, or a version, is never asked about.
  asked.length = 0;
  for (const d of [{ version: '1.0.0' }, { package: '../x?y', version: '1.0.0' }, { package: 'a b', version: '1.0.0' }, at('unknown')]) assert.equal(await providerUpdate(d, npm({})), undefined);
  assert.deepEqual(asked, []);
  // No answer, or none of npm's: nothing is said.
  assert.equal(await providerUpdate(at('1.0.0'), (async () => { throw new Error('offline'); }) as typeof fetch), undefined);
  assert.equal(await providerUpdate(at('1.0.0'), (async () => new Response('no', { status: 404 })) as typeof fetch), undefined);
});

test('the text for another machine has what it needs and nothing secret', () => {
  setSecret('refresh-token', 'fake-refresh');
  const joined = loadProvider()!;
  const text = inviteText(joined);
  assert.match(text, /^  sf login sf\.example\.test$/m, 'no --email: that skips the code');
  assert.match(text, /sf-setup\/SKILL\.md/);
  assert.ok(!text.includes('fake-refresh'));
  assert.ok(!/https?:\/\/[^/\s]*@/.test(text), 'no login in the repo address');
  // Joined through a website, the other machine does too: only the website is in the command.
  const short = inviteText({ ...joined, site: 'example.com' });
  assert.match(short, /^  sf login example\.com$/m);
  assert.doesNotMatch(short, /sf\.example|email/);
  assert.match(text, /^  npm install -g session-foundry$/m);
});

test('skills go to each Claude account and once for Codex, and never replace somebody else\'s', () => {
  for (const d of ['.claude', '.claude-work', '.codex']) mkdirSync(path.join(home, d), { recursive: true });
  writeFileSync(path.join(home, '.claude', '.claude.json'), '{}');
  for (const d of ['.claude', '.claude-work']) mkdirSync(path.join(home, d, 'projects'), { recursive: true });
  mkdirSync(path.join(home, '.codex', 'sessions'), { recursive: true });
  const made = installSkills();
  assert.ok(made.includes(path.join(home, '.agents', 'skills', 'sf-control')), made.join());
  assert.ok(made.includes(path.join(home, '.claude', 'skills', 'sf-control')), made.join());
  for (const m of made) assert.match(readFileSync(path.join(m, 'SKILL.md'), 'utf8'), /^name: sf-control$/m);
  assert.ok(skillsInstalled());
  assert.deepEqual(installSkills(), made, 'safe to run again');
  assert.deepEqual(uninstallSkills(), made);
  assert.ok(!existsSync(made[0]));
  const other = path.join(home, '.claude', 'skills', 'sf-control');
  mkdirSync(other);
  writeFileSync(path.join(other, 'SKILL.md'), 'mine');
  assert.throws(() => installSkills(), /isn't from sf/);
  assert.equal(readFileSync(path.join(other, 'SKILL.md'), 'utf8'), 'mine');
});

test('sf upgrade updates only a clean checkout on main, and says when there is nothing new', async () => {
  const { execFileSync } = await import('node:child_process');
  const { updateCheckout, updatePackage } = await import('../src/update.js');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd, stdio: 'pipe' });
  const origin = path.join(tmp, 'origin.git');
  const dir = path.join(tmp, 'checkout');
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, dir);
  writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'one');
  git(dir, 'push', '-q', 'origin', 'HEAD:main');
  const log: string[] = [];
  assert.equal(updateCheckout((s) => log.push(s), dir), undefined);
  assert.match(log.at(-1)!, /up to date/);
  writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  assert.throws(() => updateCheckout(() => {}, dir), /local changes/);
  git(dir, 'checkout', '-q', '--', 'a.txt');
  git(dir, 'switch', '-q', '-c', 'other');
  assert.throws(() => updateCheckout(() => {}, dir), /on other, not main/);
  const noNpm = () => {
    throw new Error('no npm');
  };
  assert.throws(() => updatePackage((s) => log.push(s), tmp, noNpm), /neither a git checkout nor installed with npm install -g/);
});

test('sf upgrade updates a global npm install to the newest version, and leaves a project\'s copy alone', async () => {
  const { newer, updatePackage } = await import('../src/update.js');
  // A prerelease is not replaced by the older release npm calls the latest.
  for (const [a, b] of [['1.10.0', '1.9.0'], ['2.0.0', '2.0.0-beta.1'], ['2.0.0-beta.10', '2.0.0-beta.9'], ['2.0.0-beta.1', '1.9.9']]) {
    assert.deepEqual([newer(a, b), newer(b, a), newer(a, a)], [true, false, false], `${a} ${b}`);
  }
  const root = path.join(tmp, 'npm-global');
  const dir = path.join(root, 'session-foundry');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'session-foundry', version: '1.0.0' }));
  const calls: string[] = [];
  let latest = '1.0.0';
  const npm = (cmd: string, args: string[]) => {
    calls.push([path.basename(cmd), ...args].join(' '));
    if (args[0] === 'root') return root;
    if (args[0] === 'view') return latest;
    return '';
  };
  const log: string[] = [];
  assert.equal(updatePackage((s) => log.push(s), dir, npm), undefined);
  assert.match(log.at(-1)!, /up to date/);
  latest = '1.1.0';
  assert.deepEqual(updatePackage((s) => log.push(s), dir, npm), { from: '1.0.0', to: '1.1.0' });
  assert.ok(calls.includes('npm install -g --no-audit --no-fund session-foundry@1.1.0'), calls.join('\n'));
  // Inside some project's node_modules: not ours to update.
  const other = path.join(tmp, 'project', 'node_modules', 'session-foundry');
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(other, 'package.json'), JSON.stringify({ name: 'session-foundry', version: '1.0.0' }));
  calls.length = 0;
  assert.throws(() => updatePackage((s) => log.push(s), other, npm), /can't update itself/);
  assert.ok(!calls.some((c) => c.startsWith('npm install')));
});

test('sf upgrade replaces an npm install on Windows while its native program runs', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  const { spawn } = await import('node:child_process');
  const { copyFileSync, renameSync, readdirSync } = await import('node:fs');
  const { updatePackage } = await import('../src/update.js');
  const prefix = path.join(tmp, 'npm-win');
  const root = path.join(prefix, 'node_modules');
  const dir = path.join(root, 'session-foundry');
  const bin = path.join(dir, 'cli', 'native', 'bin', `win32-${process.arch}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'session-foundry', version: '1.0.0' }));
  copyFileSync(process.execPath, path.join(bin, 'sf-check.exe'));
  const running = spawn(path.join(bin, 'sf-check.exe'), ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', cwd: tmp });
  await new Promise((r) => running.once('spawn', r));
  let fails = true;
  const npm = (_cmd: string, args: string[]) => {
    if (args[0] === 'root') return root;
    if (args[0] === 'view') return '1.1.0';
    if (args[0] === 'install') {
      if (fails) throw new Error('no network');
      renameSync(dir, `${dir}-replaced`); // what npm does first
    }
    return '';
  };
  try {
    assert.throws(() => updatePackage(() => {}, dir, npm), /no network/);
    assert.ok(existsSync(path.join(bin, 'sf-check.exe')), 'put back when the install fails');
    fails = false;
    assert.deepEqual(updatePackage(() => {}, dir, npm), { from: '1.0.0', to: '1.1.0' });
    assert.ok(readdirSync(prefix).some((n) => n.startsWith('.sf-check-old-')));
  } finally {
    running.kill();
    await new Promise((r) => running.once('exit', r));
  }
});

test('sf upgrade builds again after a build that failed, though main has nothing new', { skip: process.platform === 'win32' }, async () => {
  const { execFileSync } = await import('node:child_process');
  const { updateCheckout } = await import('../src/update.js');
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd, stdio: 'pipe' }).toString().trim();
  const [origin, dir, other, bin] = ['o2.git', 'c2', 'c2-other', 'bin2'].map((n) => path.join(tmp, n));
  const commit = (n: string) => {
    writeFileSync(path.join(other, 'a.txt'), n);
    git(other, 'add', 'a.txt');
    git(other, 'commit', '-q', '-m', n);
    git(other, 'push', '-q', 'origin', 'HEAD:main');
    return git(other, 'rev-parse', '--short=7', 'HEAD');
  };
  git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
  git(tmp, 'clone', '-q', origin, other);
  const first = commit('one');
  git(tmp, 'clone', '-q', origin, dir);
  const second = commit('two');
  // An npm that fails while a file says so.
  mkdirSync(bin);
  const broken = path.join(tmp, 'npm-broken');
  writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\n[ ! -e '${broken}' ]\n`, { mode: 0o755 });
  writeFileSync(broken, '');
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    assert.throws(() => updateCheckout(() => {}, dir));
    assert.equal(git(dir, 'rev-parse', '--short=7', 'HEAD'), second, 'pulled, but not built');
    assert.throws(() => updateCheckout(() => {}, dir), 'still not built');
    rmSync(broken);
    assert.deepEqual(updateCheckout(() => {}, dir), { from: first, to: second });
    assert.equal(updateCheckout(() => {}, dir), undefined);
  } finally {
    process.env.PATH = PATH;
  }
});

test('sf trust lists every way in, and rm ends one: never by a guess, and a machine with every other sign-in', async (t) => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase(1);
  const at = new Date().toISOString();
  const keys = deriveKeys(newContentKey());
  const id = (n: number) => `${String(n).repeat(8)}-0000-4000-8000-000000000000`;
  const [ME, OLD, NEW, TWIN, TWIN2, KEEP, LOST, WEB] = [1, 2, 3, 4, 5, 6, 7, 8].map(id);
  const named = (id: string, name: string, more: object = {}) => ({ id, name, name_tag: nameTag(keys, id, name), last_seen: at, platform: 'test', revoked_at: null, ...more });
  fake.tables.sf_machines.push(named(ME, 'here'), named(OLD, 'mini', { revoked_at: '2026-01-01T00:00:00Z' }), named(NEW, 'mini'), named(TWIN, 'twin'), named(TWIN2, 'twin'), named(KEEP, 'studio'),
    // This one's name was changed in the cloud by someone without the key, to that of a machine to keep.
    { ...named(LOST, 'lost'), name: 'studio' }, { ...named(WEB, 'web'), platform: 'web' });
  const [BROWSER, FORGED, APP, TOKEN, APPTOKEN] = ['a', 'b', 'c', 'd', 'e'].map((x) => `${x.repeat(8)}-0000-4000-8000-000000000000`);
  let down = true;
  const impl = (async (url: any, init: any) => {
    const said = await fake.impl(url, init);
    // Marked as removed, and then the other sign-ins could not be ended.
    return down && String(url).endsWith('/machines_rm') ? new Response('', { status: 500 }) : said;
  }) as typeof fetch;
  const api = new Api({ address: 'https://sf.example.test' }, impl);
  const conn = { api, keys, cfg: { machineId: ME } } as any;
  // This machine lets a browser and an app in, as their codes do.
  const dk = await ensureDeviceKey(conn.api, keys, { machineId: ME, machineName: 'here' });
  const letIn = (x: string, name: string, app = '') => ({ id: x, name, machine_id: ME, sig: signWith(dk, `sf-letin-${app}v1|${ME}|${x}`), created_at: at, removed_at: null });
  fake.tables.sf_browsers.push(letIn(BROWSER, 'Chrome on macOS'), { ...letIn(FORGED, 'Safari'), sig: 'AAAA' }, letIn(APP, 'Claude', 'app-'));
  fake.tables.sf_tokens.push({ id: TOKEN, name: 'ci', created_at: at, last_used_at: null, scope: { projects: ['payments'], actions: ['sf:ReadSession'] }, app: null }, { id: APPTOKEN, name: 'app Claude', created_at: at, last_used_at: at, scope: null, app: APP });

  fake.tables.sf_keyring = [{ owner_id: 'user-1', by_recovery: {}, created_at: '2026-12-01T00:00:00Z', rotated_at: at }];

  const { list } = await access(conn);
  const of = (x: string) => list.find((a) => a.id === x)!;
  assert.deepEqual([of(ME).access, of(ME).thisMachine, of(NEW).access, of(OLD), of(WEB).access], ['full', true, 'full', undefined, 'none']);
  assert.deepEqual([of(BROWSER).kind, of(BROWSER).access, of(BROWSER).letInBy], ['browser', 'control', 'here']);
  assert.deepEqual([of(FORGED).access, of(FORGED).letInBy], ['none', null], 'a row that no machine signed lets nothing in');
  assert.deepEqual([of(APP).kind, of(APP).name, of(APP).access, of(APP).lastUsed, of(APPTOKEN)], ['app', 'app Claude', 'control', at, undefined], 'an app and its token are one');
  assert.deepEqual([of(TOKEN).kind, of(TOKEN).access, of(TOKEN).note], ['token', 'read', 'only projects payments; sf:ReadSession']);
  assert.equal(of(LOST).name, LOST.slice(0, 8));
  assert.deepEqual([of('recovery').kind, of('recovery').since], ['recovery', at], 'the recovery code is a way in too');

  const said: string[] = [];
  const told: string[] = [];
  t.mock.method(process, 'exit', () => {
    throw new Error('exit');
  });
  t.mock.method(process.stderr, 'write', (s: string) => said.push(s) > 0);
  t.mock.method(process.stdout, 'write', (s: string) => told.push(s) > 0);
  const asked: string[] = [];
  const yes = async (q: string) => asked.push(q) > 0;
  const rm = (name: string, ask: (q: string) => Promise<boolean> = yes) => remove(conn, name, ask);
  const when = (x: string) => fake.tables.sf_machines.find((m) => m.id === x).revoked_at;

  await assert.rejects(rm('recovery code'), /exit/);
  assert.match(said.pop()!, /always one recovery code/);
  await rm('Chrome on macOS');
  await rm('ci');
  await rm('app Claude');
  assert.deepEqual([fake.tables.sf_browsers.filter((b) => b.removed_at).map((b) => b.id), fake.tables.sf_tokens.length, asked.length], [[BROWSER, APP], 0, 0]);

  // A machine takes a yes; the others could not be signed out: it is cut off all the same, and running it again does the rest.
  await assert.rejects(rm('mini', async () => false), /exit/);
  assert.equal(when(NEW), null);
  await assert.rejects(rm('mini'), /exit/);
  assert.match(said.join(''), /"mini" may be removed, .* Run this again/);
  assert.ok(when(NEW) >= at);
  down = false;
  await rm('mini');
  assert.equal(when(OLD), '2026-01-01T00:00:00Z');
  // It says what ended with it, and what removing can't do.
  assert.match(told.join(''), /Removed "mini" and ended every other sign-in of yours: your other machines, every API token.*\nRun sf login on the machines you keep, and make new tokens/);
  assert.match(told.join(''), /still holds .* your content key\. .* sf can't change the key yet/);
  await assert.rejects(rm('twin'), /exit/);
  assert.match(said.join(''), /2 have the name "twin"\. Say which by its id: 44444444 \(machine\), 55555555 \(machine\)/);
  assert.deepEqual([when(TWIN), when(TWIN2)], [null, null]);
  await rm('55555555');
  assert.deepEqual([when(TWIN), when(TWIN2) >= at], [null, true]);
  // By the name sf trust shows: a name its machine didn't sign is not one, and the start of its id is.
  await rm('studio');
  assert.deepEqual([when(KEEP) >= at, when(LOST)], [true, null]);
  await assert.rejects(rm('lost'), /exit/);
  assert.match(said.join(''), /Nothing named "lost" has access/);
  await rm('77777777');
  assert.ok(when(LOST) >= at);
  await assert.rejects(rm('here'), /exit/);
  assert.match(said.join(''), /this machine; use sf logout/);
  // Where the database keeps saved chats has no key to sign with, and is "web" by what it is.
  await rm('web');
  assert.ok(when(WEB) >= at);
});
