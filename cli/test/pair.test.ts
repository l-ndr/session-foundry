import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-pair-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
for (const v of ['SF_CHAT', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[v];

const { browserPairingSecrets, deriveKeys, newPairingCode, normalizePairingCode, openFromPairing, pairingSecrets, sealForPairing } = await import('../src/sync/crypto.js');
const { PACKAGE_ROOT } = await import('../src/util.js');
const { createPairing, logout, moved, webLink, pairIn, registerMachine, signedInAs, projectAt, startSync } = await import('../src/sync/signin.js');
const { connect } = await import('../src/sync/connect.js');
const { Api } = await import('../src/sync/api.js');
const { saveProject, Supabase } = await import('../src/sync/supabase.js');
const { getSecret, setSecret } = await import('../src/sync/credstore.js');
const { remoteOn } = await import('../src/remote/switch.js');
const { loadPolicy } = await import('../src/remote/policy.js');
const { keyTag } = await import('../src/remote/device.js');
const { fakeSupabase } = await import('./fake-supabase.js');

test('pairing codes are easy to type and forgiving to read', () => {
  const code = newPairingCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(normalizePairingCode(code.toLowerCase().replace(/-/g, ' ')), code);
  assert.equal(normalizePairingCode('abcd-efgh-o1lI'), 'ABCD-EFGH-0111');
  assert.equal(normalizePairingCode('ABCD-EFGH-JKL'), undefined, 'too short');
  assert.equal(normalizePairingCode('ABCD-EFGH-JKLU'), undefined, 'U is not in the alphabet');
});

test('only the right code opens the key, and Supabase sees nothing of the code', () => {
  const code = newPairingCode();
  const a = pairingSecrets(code);
  assert.deepEqual(pairingSecrets(code.toLowerCase()), a, 'the same code gives the same values');
  assert.match(a.id, /^[0-9a-f]{32}$/);
  assert.match(a.auth, /^[0-9a-f]{64}$/);
  const key = randomBytes(32);
  const sealed = sealForPairing(key, a.wrap);
  assert.deepEqual(openFromPairing(sealed, a.wrap), key);
  // Every character counts for every value. So a code that differs in one place has another row, and
  // whoever reads the row's name has no part of the code to start guessing from.
  const raw = code.replaceAll('-', '');
  for (let i = 0; i < raw.length; i++) {
    const b = pairingSecrets(raw.slice(0, i) + (raw[i] === 'A' ? 'B' : 'A') + raw.slice(i + 1));
    assert.notEqual(b.id, a.id, `character ${i + 1} is in the row's name`);
    assert.notEqual(b.auth, a.auth);
    assert.throws(() => openFromPairing(sealed, b.wrap));
  }
  // What a machine's code makes, a browser's code of the same characters does not.
  assert.notEqual(browserPairingSecrets(code).id, a.id);
});

/**
 * Supabase as far as pairing goes: sf_pair_create and the sf-pair function,
 * which spends a row once, checks `auth` against the stored hash as the SQL
 * does, and gives out a token hash that /auth/v1/verify takes.
 */
function fakePairing(machines: any[]) {
  const rows = new Map<string, any>();
  const cloud = fakeSupabase();
  cloud.tables.sf_machines.push(...machines);
  const fetchImpl = (async (input: any, init: any) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/rest/v1/rpc/sf_pair_create') {
      assert.match(init.headers.authorization, /^Bearer /);
      // All six by name: a project whose function takes fewer then answers that it has no such function.
      assert.deepEqual(Object.keys(body).sort(), ['p_auth_hash', 'p_browser', 'p_browser_sig', 'p_id', 'p_machine', 'p_wrapped_key']);
      assert.match(body.p_id, /^[0-9a-f]{32}$/);
      rows.set(body.p_id, body);
      return json(new Date(Date.now() + 600_000).toISOString());
    }
    if (url.pathname === '/functions/v1/sf-pair') {
      assert.equal(init.headers.authorization, undefined, 'the new machine has no token to send');
      assert.match(body.id, /^[0-9a-f]{32}$/);
      const r = rows.get(body.id);
      if (!r || r.p_auth_hash !== createHash('sha256').update(body.auth).digest('hex')) return json({ error: 'That code is wrong, used or more than 10 minutes old.' }, 403);
      rows.delete(body.id);
      return json({ token_hash: 'th-1', type: 'magiclink', email: 'dev@example.com', wrapped_key: r.p_wrapped_key, machine_id: r.p_machine });
    }
    if (url.pathname === '/auth/v1/verify') {
      assert.deepEqual(body, { token_hash: 'th-1', type: 'magiclink' });
      return json({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600, user: { id: 'user-1' } });
    }
    if (url.pathname.startsWith('/functions/v1/sf-api/')) return cloud.impl(input, init);
    return json({ message: `unexpected ${url.pathname}` }, 500);
  }) as typeof fetch;
  return { fetchImpl, rows };
}

test('a code from one machine signs another in, with the content key, once', async () => {
  const key = randomBytes(32);
  saveProject({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake', email: 'dev@example.com', machineId: 'm-old', machineName: 'old' } as any);
  setSecret('content-key', key.toString('base64'));
  setSecret('refresh-token', 'rt-old');
  setSecret('access-token', `${Math.floor(Date.now() / 1000) + 3600} at-old`);
  const pub = randomBytes(32).toString('base64');
  const machines = [{ id: 'm-old', name: 'old', device_key: pub, device_key_tag: keyTag(deriveKeys(key), 'm-old', pub) }];
  const fake = fakePairing(machines);

  const { code, expiresAt } = await createPairing(connect(fake.fetchImpl)!);
  assert.ok(Date.parse(expiresAt) > Date.now());
  const [row] = [...fake.rows.values()];
  assert.equal(row.p_id, pairingSecrets(code).id);
  assert.deepEqual([row.p_browser, row.p_browser_sig], [null, null]);
  assert.ok(!JSON.stringify(row).includes(key.toString('base64')), 'the key is not stored as it is');

  // The new machine, with nothing saved yet.
  setSecret('refresh-token', '');
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake' }, fake.fetchImpl);
  const r = await pairIn(sb, code.toLowerCase());
  assert.equal(r.email, 'dev@example.com');
  assert.deepEqual(r.key, key);
  assert.equal(getSecret('refresh-token'), '', 'still waiting for registration');
  sb.api.saveSession();
  assert.equal(getSecret('refresh-token'), 'rt-new', 'it has a session of its own');

  await assert.rejects(pairIn(sb, code), /wrong, used/, 'a code works once');
});

test("the web app's code signs a machine in, without a key", async () => {
  // The web app's own file, as it runs there.
  const { codeRow, newCode } = await import(pathToFileURL(path.join(PACKAGE_ROOT, 'web', 'lib', 'machine-code.ts')).href);
  const code = newCode();
  const fake = fakePairing([]);
  const row = await codeRow(code);
  fake.rows.set(row.p_id, { ...row, p_wrapped_key: null, p_machine: null });
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake' }, fake.fetchImpl);
  assert.deepEqual(await pairIn(sb, ` ${code.toLowerCase()} `), { email: 'dev@example.com' });
  await assert.rejects(pairIn(sb, code), /wrong, used/, 'once');
});

test('an address says which project it is: a website names one, a Supabase project gives its public key', async () => {
  const asked: string[] = [];
  const SITE = '/.well-known/session-foundry.json';
  const at = (answers: Record<string, unknown>, status = 200) => (async (u: any) => {
    asked.push(String(u));
    const a = answers[new URL(String(u)).pathname];
    return a === undefined ? new Response('{"message":"no Route matched"}', { status: 404 }) : new Response(typeof a === 'string' ? a : JSON.stringify(a), { status });
  }) as typeof fetch;
  const good = { url: 'https://api.example.com/', anon_key: 'sb_publishable_fake' };
  for (const typed of ['example.com', 'https://Example.com/']) assert.deepEqual(await projectAt(typed, at({ [SITE]: good })), { site: 'example.com', url: 'https://api.example.com', anonKey: 'sb_publishable_fake' });
  assert.deepEqual(asked, Array(2).fill(`https://example.com${SITE}`));
  // A project speaks for itself alone: an address in its answer counts for nothing.
  const own = at({ '/functions/v1/sf-pair': { anon_key: 'sb_publishable_fake', url: 'https://evil.example' } });
  assert.deepEqual(await projectAt('abc.supabase.co', own), { site: undefined, url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake' });
  asked.length = 0;
  // A code typed in the wrong place is not looked up as an address, and nothing is asked over plain http.
  for (const no of ['ABCD-EFGH-JKMN', 'https://example.com/app', 'https://example.com?x=1', '']) await assert.rejects(projectAt(no, at({ [SITE]: good })), /not an address/, no);
  await assert.rejects(projectAt('http://example.com', at({ [SITE]: good })), /https/);
  assert.deepEqual(asked, []);
  for (const bad of [{}, null, '<html>', { ...good, anon_key: 'x; rm -rf ~' }, { ...good, url: 7 }]) await assert.rejects(projectAt('example.com', at({ [SITE]: bad })), /not a Session Foundry website/);
  await assert.rejects(projectAt('example.com', at({ [SITE]: good }, 301)), /not a Session Foundry website/, 'a redirect is not followed');
  await assert.rejects(projectAt('example.com', at({ [SITE]: { ...good, url: 'http://api.example.com' } })), /https/);
  await assert.rejects(projectAt('abc.supabase.co', at({})), /run sf-setup/, 'one that an older sf set up, or none');
  await assert.rejects(projectAt('abc.supabase.co', at({ '/functions/v1/sf-pair': { anon_key: `sb_${'secret'}_x` } })), /secret key/);
});

test('sf login --web signs in the web app on this computer, and leaves no code or key behind', async () => {
  const key = randomBytes(32);
  setSecret('content-key', key.toString('base64'));
  setSecret('access-token', `${Math.floor(Date.now() / 1000) + 3600} at-old`);
  const fake = fakePairing([]);
  let up = '';
  const seen = (async (u: any, i: any) => ((up += i?.body ?? ''), fake.fetchImpl(u, i))) as typeof fetch;
  assert.equal(await webLink(connect(seen)!, 'http://localhost:3001'), 'http://localhost:3001/auth/callback?token_hash=th-1&type=magiclink');
  assert.equal(fake.rows.size, 0);
  assert.ok(up && !up.includes(key.toString('base64')));
  for (const elsewhere of ['https://example.com', 'http://localhost.example.com:3000', 'http://localhost@example.com', 'x']) await assert.rejects(webLink(connect(seen)!, elsewhere), /on this computer/);
});

test('a machine keeps its id only for the same person in the same project', () => {
  const before = { url: 'https://abc.supabase.co', anonKey: 'k', email: 'Dev@example.com', machineId: 'm-1', machineName: 'mini', loginAt: '2026-12-01T00:00:00Z' };
  const now = { ...before, anonKey: 'k2', email: 'dev@example.com' };
  assert.deepEqual(signedInAs(before, now), now);
  assert.deepEqual(signedInAs(undefined, now), now);
  for (const other of [{ url: 'https://def.supabase.co' }, { email: 'eve@example.com' }]) {
    const r = signedInAs(before, { ...now, ...other });
    assert.deepEqual([r.machineId, r.loginAt, r.machineName], [undefined, undefined, 'mini']);
  }
});

test('a revoked machine that signs in again is a new one, with new keys and a name the database takes', async () => {
  const rows: any[] = [{ id: 'm-lost', name: 'mini', revoked_at: '2026-12-01T00:00:00Z' }, { id: 'm-kept', name: 'studio', revoked_at: null }];
  const impl = (async (input: any, init: any) => {
    const url = new URL(String(input));
    const json = (v: unknown, status = 200) => new Response(v === undefined ? '' : JSON.stringify(v), { status });
    if (url.pathname === '/auth/v1/token') return json({ access_token: 'at', refresh_token: 'rt2', expires_in: 3600, user: { id: 'user-1' } });
    assert.equal(`${init.method} ${url.pathname}`, 'POST /rest/v1/sf_machines');
    const row = JSON.parse(init.body);
    // What the database answers for a revoked row (sf_keep_revoked; setup/test/database.test.ts asks the real one).
    if (rows.some((r) => r.id === row.id && r.revoked_at)) return json({ code: 'P0001', message: 'machine is revoked' }, 400);
    rows.splice(0, rows.length, ...rows.filter((r) => r.id !== row.id), row);
    return json(undefined, 201);
  }) as typeof fetch;
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl);
  const cfg = (machineId: string, machineName?: string) => ({ url: 'https://abc.supabase.co', anonKey: 'anon', machineId, machineName });
  const secrets = () => ['device-key', 'seal-key'].map((s) => getSecret(s));
  setSecret('refresh-token', 'rt');
  for (const s of ['device-key', 'seal-key']) setSecret(s, 'of-the-revoked-machine');

  // One that isn't revoked stays who it is.
  assert.equal((await registerMachine(sb(), cfg('m-kept', 'studio'))).machineId, 'm-kept');
  assert.deepEqual(secrets(), ['of-the-revoked-machine', 'of-the-revoked-machine']);
  // The revoked one: the database would take its old key under no other id, so the keys go with the id.
  const again = await registerMachine(sb(), cfg('m-lost', 'mini'));
  assert.notEqual(again.machineId, 'm-lost');
  assert.equal(again.machineName, 'mini');
  assert.deepEqual(secrets(), [undefined, undefined]);
  assert.deepEqual(rows.map((r) => [r.id === again.machineId ? 'new' : r.id, r.name, Boolean(r.revoked_at)]), [['m-lost', 'mini', true], ['m-kept', 'studio', false], ['new', 'mini', false]]);
  // A first name is the host's, and a saved one is brought within what a name may be.
  assert.match((await registerMachine(sb(), cfg('m-new'))).machineName!, /^[A-Za-z0-9_.-]{1,63}$/);
  assert.equal((await registerMachine(sb(), cfg('m-new', "Dev's Mac mini"))).machineName, 'Dev-s-Mac-mini');
});

test('a key no machine vouches for is not used', async () => {
  const fake = fakePairing([{ id: 'm-old', name: 'old', device_key: 'x', device_key_tag: 'not-a-tag' }]);
  const code = newPairingCode();
  const { id, auth, wrap } = pairingSecrets(code);
  fake.rows.set(id, { p_auth_hash: createHash('sha256').update(auth).digest('hex'), p_wrapped_key: sealForPairing(randomBytes(32), wrap), p_machine: 'm-old' });
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake' }, fake.fetchImpl);
  const r = await pairIn(sb, code);
  assert.equal(r.email, 'dev@example.com');
  assert.equal(r.key, undefined);
});

test('only the machine that made the code vouches for its key, not another one', async () => {
  const key = randomBytes(32);
  const pub = randomBytes(32).toString('base64');
  const fake = fakePairing([{ id: 'm-other', name: 'other', device_key: pub, device_key_tag: keyTag(deriveKeys(key), 'm-other', pub) }]);
  const code = newPairingCode();
  const { id, auth, wrap } = pairingSecrets(code);
  fake.rows.set(id, { p_auth_hash: createHash('sha256').update(auth).digest('hex'), p_wrapped_key: sealForPairing(key, wrap), p_machine: 'm-old' });
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake' }, fake.fetchImpl);
  assert.equal((await pairIn(sb, code)).key, undefined);
});

test('a project an older sf set up says so, with the fix, for functions and tables alike', async () => {
  const missing = { fn: { message: 'Requested function was not found' }, rpc: { code: 'PGRST202', message: 'Could not find the function public.sf_x' }, table: { code: 'PGRST205', message: "Could not find the table 'public.sf_x'" } };
  for (const body of Object.values(missing)) {
    const fetchImpl = (async () => new Response(JSON.stringify(body), { status: 404 })) as typeof fetch;
    const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake' }, fetchImpl);
    await assert.rejects(pairIn(sb, newPairingCode()), /older than this sf .*: run sf-setup\.$/);
  }
  // Making a code says so too: its function there takes fewer arguments than this sf names.
  const fewer = (async () => new Response(JSON.stringify(missing.rpc), { status: 404 })) as typeof fetch;
  await assert.rejects(createPairing(connect(fewer)!), /older than this sf .*: run sf-setup\.$/);
});

test('an interrupted login leaves the current project signed in, even after refreshing', async () => {
  setSecret('refresh-token', 'previous');
  const access = `${Math.floor(Date.now() / 1000) + 3600} previous-access`;
  setSecret('access-token', access);
  const cloud = fakeSupabase();
  const sb = new Supabase({ url: 'https://other.supabase.co', anonKey: 'anon' }, async (url, init) => {
    if (String(url).endsWith('/verify')) {
      return Response.json({ access_token: 'new', refresh_token: 'pending', expires_at: 1 });
    }
    if (!String(url).endsWith('/login_renew')) return cloud.impl(url as any, init as any);
    assert.deepEqual(JSON.parse(String(init?.body)), { renew_token: 'pending' });
    return Response.json({ access_token: 'fresh', renew_token: 'rotated', expires: new Date(Date.now() + 3600_000).toISOString(), person: { id: 'user-1' } });
  });
  await sb.verifyCode('dev@example.test', '123456');
  assert.equal(await sb.api.accessToken(), 'fresh');
  assert.equal(getSecret('refresh-token'), 'previous');
  assert.equal(getSecret('access-token'), access);
  sb.api.saveSession();
  assert.equal(getSecret('refresh-token'), 'rotated');
  assert.match(getSecret('access-token')!, / fresh$/);
});

test('a late rejection reuses the renewal another request completed', async () => {
  setSecret('refresh-token', 'rt');
  setSecret('access-token', `${Math.floor(Date.now() / 1000) + 3600} old`);
  const cloud = fakeSupabase();
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { release = resolve; });
  let renewed = 0;
  const api = new Api({ url: 'https://abc.supabase.co' }, (async (url: any, init: any) => {
    if (String(url).endsWith('/login_renew')) renewed++;
    else if (init.headers.authorization === 'Bearer old') {
      if (String(url).endsWith('/files')) await ready;
      return Response.json({ code: 'signed_out', message: 'Sign in again.' }, { status: 401 });
    }
    const answer = await cloud.impl(url, init);
    if (String(url).endsWith('/ls')) release();
    return answer;
  }) as typeof fetch);
  const [files, list] = await Promise.all([api.all('files', {}), api.all('ls', {})]);
  assert.deepEqual([files, list, renewed], [[], [], 1]);
});

test('sf login takes background sync along to another project, and leaves it alone otherwise', () => {
  const at = (url: string, machineId?: string) => ({ url, anonKey: 'sb_publishable_fake', machineId });
  const here = at('https://abc.supabase.co', 'm-1');
  assert.equal(moved(undefined, here), false, 'the first sign-in');
  assert.equal(moved(at(here.url), here), false, 'nothing ran for a machine without an id');
  assert.equal(moved(here, { ...here }), false, 'signed in again: a session it hosts goes on');
  assert.equal(moved(here, at('https://xyz.supabase.co', 'm-2')), true);
  assert.equal(moved(here, at(here.url, 'm-2')), true, 'someone else, or registered again after a revoke');
  // "checked" is what says that it runs; taking it out removes that.
  const checked = path.join(process.env.SF_STATE_DIR!, 'checked');
  const { PATH, XDG_CONFIG_HOME } = process.env;
  Object.assign(process.env, { PATH: '', XDG_CONFIG_HOME: path.join(tmp, 'config') }); // never the scheduler of the machine this runs on
  try {
    writeFileSync(checked, '');
    startSync(false);
    assert.ok(existsSync(checked));
    startSync(true);
    assert.equal(existsSync(checked), false);
  } finally {
    process.env.PATH = PATH;
    if (XDG_CONFIG_HOME === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = XDG_CONFIG_HOME;
  }
});

test('sf logout undoes what sf set up here, keys, hooks and skill', async () => {
  const home = process.env.SF_HOME_OVERRIDE!;
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  const settings = path.join(home, '.claude', 'settings.json');
  writeFileSync(settings, JSON.stringify({ model: 'opus' }));
  const skill = path.join(home, '.claude', 'skills', 'sf-control');
  remoteOn();
  assert.ok(existsSync(skill) && /hooks/.test(readFileSync(settings, 'utf8')) && loadPolicy().enabled);
  saveProject({ url: 'http://127.0.0.1:9', anonKey: 'anon', machineId: 'm-1', machineName: 'here' }); // offline: it signs out here all the same
  for (const k of ['refresh-token', 'content-key', 'device-key'] as const) setSecret(k, 'x');
  const checked = path.join(process.env.SF_STATE_DIR!, 'checked');
  writeFileSync(checked, '');
  const { PATH } = process.env;
  process.env.PATH = '';
  try {
    await logout();
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(process.exitCode, undefined);
  assert.deepEqual(['refresh-token', 'content-key', 'device-key'].map((k) => getSecret(k as any) || undefined), [undefined, undefined, undefined]);
  assert.equal(existsSync(checked), false);
  assert.equal(existsSync(skill), false);
  assert.equal(loadPolicy().enabled, false);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { model: 'opus' });
});

test('codes are for a person at a terminal: an agent gets the line to pass on, and no code', () => {
  saveProject({ url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake', machineId: 'm-1', machineName: 'here' });
  setSecret('refresh-token', 'rt');
  setSecret('content-key', randomBytes(32).toString('base64'));
  // No network is asked: abc.supabase.co would answer nothing, and nothing here waits for it.
  const sf = (...args: string[]) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'dist', 'cli', 'src', 'cli.js'), ...args], { encoding: 'utf8', input: '' });
  for (const args of [['machine'], ['browser'], ['app'], ['token', 'ci bot', '--action', 'sf:SaveSession'], ['rm', 'mini']]) {
    const r = sf('trust', ...args);
    assert.deepEqual([r.status, r.stdout], [1, ''], args.join(' '));
    assert.ok(r.stderr.includes(`own terminal: sf trust ${args.map((a) => (/ /.test(a) ? `'${a}'` : a)).join(' ')}`), r.stderr);
  }
  assert.match(sf('login', 'example.com').stderr, /own terminal: sf login example\.com/);
});
