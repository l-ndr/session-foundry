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
const { loadProject, NEEDS_SETUP, projectBehind, saveProject, Supabase } = await import('../src/sync/supabase.js');
const { isSecretKey, isSignUpRefused, newRecovery, projectKey } = await import('../src/sync/signin.js');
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
  saveProject({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake', email: 'dev@example.com', machineId: 'm1', machineName: 'laptop' } as any);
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
  const cfg = { url: 'https://abc.supabase.co', anonKey: 'anon' };
  const sb = new Supabase(cfg, fake.impl);
  const first = await typing([''], () => projectKey(sb));
  const [ring] = fake.tables.sf_keyring;
  const codeOn = (screen: string) => /Recovery code: ([A-Z0-9-]+)/.exec(screen)![1];
  const recovery = codeOn(first.screen);
  assert.ok(!JSON.stringify(ring).includes(first.result.toString('base64')) && !JSON.stringify(ring).includes(recovery), 'the key is stored locked');
  assert.deepEqual((await typing(['a wrong one', recovery.toLowerCase()], () => projectKey(sb))).result, first.result);
  // A new recovery code: the old one, and a passphrase from an older sf, open nothing any more.
  Object.assign(ring, { owner_id: 'user-1', by_passphrase: wrapKey(first.result, 'a long enough one') });
  setSecret('content-key', first.result.toString('base64'));
  const again = await typing([''], () => newRecovery({ sb, cfg, keys: undefined } as any));
  assert.equal(ring.by_passphrase, null);
  assert.notEqual(codeOn(again.screen), recovery);
  assert.deepEqual((await typing([recovery, codeOn(again.screen)], () => projectKey(sb))).result, first.result);
  await assert.rejects(typing([recovery, recovery, recovery], () => projectKey(sb)), /does not open/);
});

test('two machines set up at the same moment end with one key', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  fake.tables.sf_keyring = [];
  const other = newContentKey();
  const theirs = 'ABCDE-FGHJK';
  // The other machine's key arrives while this one makes its own.
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, (async (url: any, init: any) => {
    if (init?.method !== 'POST' || !String(url).includes('sf_keyring')) return fake.impl(url, init);
    assert.match(new Headers(init.headers).get('prefer')!, /ignore-duplicates/);
    fake.tables.sf_keyring = [{ owner_id: 'user-1', by_recovery: wrapKey(other, theirs) }];
    return new Response(null, { status: 201 });
  }) as typeof fetch);
  const { result, screen } = await typing([theirs], () => projectKey(sb));
  assert.match(screen, /Another machine of yours/);
  assert.deepEqual(result, other);
});

test('a key that went missing is never replaced by a new one while there are machines', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  fake.tables.sf_keyring = [];
  fake.tables.sf_machines.push({ id: 'm1', name: 'mini' });
  await assert.rejects(projectKey(new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl)), /their key is gone/);
  assert.equal(fake.tables.sf_keyring.length, 0);
});

test('a chat saved before the first machine does not stand in the way of making the key', async () => {
  setSecret('refresh-token', 'fake-refresh');
  const fake = fakeSupabase();
  fake.tables.sf_keyring = [];
  fake.tables.sf_machines.push({ id: 'chats', name: 'web', platform: 'web' });
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  assert.equal((await typing([''], () => projectKey(sb))).result.length, 32);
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

test('an email the project does not know is told apart from other sign-in errors', () => {
  assert.ok(isSignUpRefused(new Error('Supabase POST /auth/v1/otp: Database error saving new user')));
  assert.ok(isSignUpRefused(new Error('Supabase POST /auth/v1/otp: Signups not allowed for otp')));
  assert.ok(!isSignUpRefused(new Error('Supabase POST /auth/v1/otp: email rate limit exceeded')));
});

test('a project is behind when its setup is older than this sf needs, or was never recorded', async () => {
  const answer = (status: number, body: unknown) => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, (async (u: any) => new Response(JSON.stringify(String(u).includes('/auth/') ? { access_token: 'a', refresh_token: 'r' } : body), { status: String(u).includes('/auth/') ? 200 : status })) as typeof fetch);
  setSecret('refresh-token', 'fake-refresh');
  assert.equal(await projectBehind(answer(200, String(NEEDS_SETUP))), false);
  assert.equal(await projectBehind(answer(200, String(NEEDS_SETUP + 1))), false, 'a newer one still works');
  assert.equal(await projectBehind(answer(200, String(NEEDS_SETUP - 1))), true);
  assert.equal(await projectBehind(answer(404, { code: 'PGRST202', message: 'no function' })), true);
  await assert.rejects(projectBehind(answer(500, { message: 'down' })), /down/);
});

test('the text for another machine has what it needs and nothing secret', () => {
  setSecret('refresh-token', 'fake-refresh');
  const joined = loadProject()!;
  const text = inviteText(joined);
  assert.match(text, /^  sf login abc\.supabase\.co$/m, 'no --email: that skips the code');
  assert.match(text, /sf-setup\/SKILL\.md/);
  assert.ok(!text.includes('fake-refresh') && !text.includes('sb_publishable_fake'));
  assert.ok(!/https?:\/\/[^/\s]*@/.test(text), 'no login in the repo address');
  // Joined through a website, the other machine does too: nothing of the project is in the command.
  const short = inviteText({ ...joined, site: 'example.com' });
  assert.match(short, /^  sf login example\.com$/m);
  assert.doesNotMatch(short, /anon-key|supabase\.co|email/);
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

test('secret Supabase keys are recognised', () => {
  const jwt = (role: string) => `h.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.s`;
  assert.ok(isSecretKey('sb_' + 'secret_x') && isSecretKey(jwt('service_role')));
  assert.ok(!isSecretKey('sb_publishable_x') && !isSecretKey(jwt('anon')));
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

test('sf upgrade ends by saying whether the Supabase project is behind', async () => {
  const { execFile } = await import('node:child_process');
  const { createServer } = await import('node:http');
  const { fileURLToPath } = await import('node:url');
  const fake = fakeSupabase();
  // A project that is behind, then one as this sf needs it.
  let setup = NEEDS_SETUP - 1;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const r = req.url === '/rest/v1/rpc/sf_setup_version'
      ? new Response(JSON.stringify(String(setup)))
      : await fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, body: chunks.length ? Buffer.concat(chunks).toString() : undefined } as any);
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
  saveProject({ url: `http://127.0.0.1:${(server.address() as any).port}`, anonKey: 'anon', machineId: ME, machineName: 'laptop' });
  setSecret('refresh-token', 'fake-refresh');
  setSecret('content-key', newContentKey().toString('base64'));
  // The step the new build runs after every update, as sf upgrade starts it.
  const finish = () => new Promise<string>((ok) =>
    execFile(process.execPath, [fileURLToPath(new URL('../src/cli.js', import.meta.url)), 'upgrade', '--no-update'], { encoding: 'utf8' }, (_err, stdout, stderr) => ok(stdout + stderr)));
  try {
    assert.match(await finish(), /Your Supabase project is older than this sf: run sf-setup/);
    setup = NEEDS_SETUP;
    assert.doesNotMatch(await finish(), /older than this sf|Could not/);
  } finally {
    server.close();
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
    // This one's name was changed in Supabase by someone without the key, to that of a machine to keep.
    { ...named(LOST, 'lost'), name: 'studio' }, { ...named(WEB, 'web'), platform: 'web' });
  const [BROWSER, FORGED, APP, TOKEN, APPTOKEN] = ['a', 'b', 'c', 'd', 'e'].map((x) => `${x.repeat(8)}-0000-4000-8000-000000000000`);
  let down = true;
  const removed: string[] = [];
  const impl = (async (url: any, init: any) => {
    if (String(url).includes('/rpc/app_browser_remove')) {
      removed.push(JSON.parse(init.body).p_id);
      return new Response('null');
    }
    if (!String(url).includes('/logout')) return fake.impl(url, init);
    if (down) throw new TypeError('fetch failed');
    return new Response('');
  }) as typeof fetch;
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl);
  const conn = { api: sb.api, sb, keys, cfg: { machineId: ME } } as any;
  // This machine lets a browser and an app in, as their codes do.
  const dk = await ensureDeviceKey(conn.sb.api, keys, { machineId: ME, machineName: 'here' });
  const letIn = (x: string, name: string, app = '') => ({ id: x, name, machine_id: ME, sig: signWith(dk, `sf-letin-${app}v1|${ME}|${x}`), created_at: at, removed_at: null });
  fake.tables.sf_browsers.push(letIn(BROWSER, 'Chrome on macOS'), { ...letIn(FORGED, 'Safari'), sig: 'AAAA' }, letIn(APP, 'Claude', 'app-'));
  fake.tables.sf_tokens.push({ id: TOKEN, name: 'ci', created_at: at, last_used_at: null, scope: { projects: ['payments'], actions: ['sf:ReadSession'] }, app: null }, { id: APPTOKEN, name: 'app Claude', created_at: at, last_used_at: at, scope: null, app: APP });

  fake.tables.sf_keyring = [{ owner_id: 'user-1', created_at: '2026-12-01T00:00:00Z', rotated_at: at }];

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
  assert.deepEqual([removed, fake.tables.sf_tokens.length, asked.length], [[BROWSER, APP], 0, 0]);

  // A machine takes a yes; the others could not be signed out: it is cut off all the same, and running it again does the rest.
  await assert.rejects(rm('mini', async () => false), /exit/);
  assert.equal(when(NEW), null);
  await assert.rejects(rm('mini'), /exit/);
  assert.match(said.join(''), /"mini" is removed, but .* Run this again/);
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
