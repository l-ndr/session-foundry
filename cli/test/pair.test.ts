import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
const { createPairing, logout, moved, webLink, pairIn, registerMachine, signedInAs, startSync } = await import('../src/sync/signin.js');
const { connect } = await import('../src/sync/connect.js');
const { Api } = await import('../src/sync/api.js');
const { loadProvider, providerAt, saveProvider } = await import('../src/sync/provider.js');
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

test('only the right code opens the key, and the provider sees nothing of the code', () => {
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

/** A provider with these machines; the codes that wait there are `rows`. Without a sign-in only a step of signing in goes there. */
function fakePairing(machines: any[]) {
  const cloud = fakeSupabase();
  cloud.tables.sf_machines.push(...machines);
  const fetchImpl = (async (input: any, init: any) => {
    const op = /\/v1\/(\w+)$/.exec(String(input))?.[1];
    if (op) assert.equal(init.headers.authorization === undefined, ['pair_claim', 'login_finish', 'login_renew'].includes(op), op);
    return cloud.impl(input, init);
  }) as typeof fetch;
  return { fetchImpl, rows: cloud.tables.sf_pairings, cloud };
}

test('a code from one machine signs another in, with the content key, once', async () => {
  const key = randomBytes(32);
  saveProvider({ address: 'https://sf.example.test', email: 'dev@example.com', machineId: 'm-old', machineName: 'old' } as any);
  setSecret('content-key', key.toString('base64'));
  setSecret('refresh-token', 'rt-old');
  setSecret('access-token', `${Math.floor(Date.now() / 1000) + 3600} at-old`);
  const pub = randomBytes(32).toString('base64');
  const machines = [{ id: 'm-old', name: 'old', device_key: pub, device_key_tag: keyTag(deriveKeys(key), 'm-old', pub) }];
  const fake = fakePairing(machines);

  const { code, expiresAt } = await createPairing(connect(fake.fetchImpl)!);
  assert.ok(Date.parse(expiresAt) > Date.now());
  const [row] = fake.rows;
  assert.equal(row.id, pairingSecrets(code).id);
  assert.equal(row.auth_hash, createHash('sha256').update(pairingSecrets(code).auth).digest('hex'), 'only the hash of what spends it');
  assert.ok(!JSON.stringify(row).includes(key.toString('base64')), 'the key is not stored as it is');

  // The new machine, with nothing saved yet.
  setSecret('refresh-token', '');
  const api = new Api({ address: 'https://sf.example.test' }, fake.fetchImpl);
  const r = await pairIn(api, code.toLowerCase());
  assert.equal(r.email, 'me@example.test');
  assert.deepEqual(r.key, key);
  assert.equal(getSecret('refresh-token'), '', 'still waiting for registration');
  api.saveSession();
  assert.equal(getSecret('refresh-token'), 'rt-new', 'it has a session of its own');

  await assert.rejects(pairIn(api, code), /wrong, used/, 'a code works once');
});

test("the web app's code signs a machine in, without a key", async () => {
  // The web app's own file, as it runs there.
  const { codeRow, newCode } = await import(pathToFileURL(path.join(PACKAGE_ROOT, 'web', 'lib', 'machine-code.ts')).href);
  const code = newCode();
  const fake = fakePairing([]);
  const row = await codeRow(code);
  fake.rows.push({ ...row });
  const api = new Api({ address: 'https://sf.example.test' }, fake.fetchImpl);
  assert.deepEqual(await pairIn(api, ` ${code.toLowerCase()} `), { email: 'me@example.test' });
  await assert.rejects(pairIn(api, code), /wrong, used/, 'once');
});

test('an address says which provider it is: one that answers there, or the one a website names', async () => {
  const asked: string[] = [];
  const WELL_KNOWN = '/.well-known/session-foundry.json';
  const at = (answers: Record<string, unknown>, status = 200) => (async (u: any) => {
    asked.push(String(u));
    const a = answers[new URL(String(u)).pathname];
    return a === undefined ? new Response('{"message":"no Route matched"}', { status: 404 }) : new Response(typeof a === 'string' ? a : JSON.stringify(a), { status });
  }) as typeof fetch;
  const provider = { api: 1, provider: 'acme', version: '1.0.0', base: 'https://example.com/v1/', operations: [] };
  for (const typed of ['example.com', 'https://Example.com/']) assert.deepEqual(await providerAt(typed, at({ [WELL_KNOWN]: provider })), { address: 'https://example.com', site: undefined });
  assert.deepEqual(asked, Array(2).fill(`https://example.com${WELL_KNOWN}`));
  // An address can have a path: what it says of itself is under that.
  assert.deepEqual(await providerAt('example.com/team/sf/', at({ [`/team/sf${WELL_KNOWN}`]: provider })), { address: 'https://example.com/team/sf', site: undefined });
  // As websites and projects said it before: the website names the project, and a project's own address is made whole.
  const PATH = '/functions/v1/sf-api';
  assert.deepEqual(await providerAt('example.com', at({ [WELL_KNOWN]: { url: 'https://api.example.com/', anon_key: 'sb_publishable_fake' } })), { address: `https://api.example.com${PATH}`, site: 'example.com' });
  for (const typed of ['abc.supabase.co', `https://abc.supabase.co${PATH}`]) assert.deepEqual(await providerAt(typed, at({ [PATH + WELL_KNOWN]: provider })), { address: `https://abc.supabase.co${PATH}`, site: undefined });
  asked.length = 0;
  // A code typed in the wrong place is not looked up as an address, and nothing is asked over plain http.
  for (const no of ['ABCD-EFGH-JKMN', 'https://example.com?x=1', 'example.com#x', '']) await assert.rejects(providerAt(no, at({ [WELL_KNOWN]: provider })), /not an address/, no);
  await assert.rejects(providerAt('http://example.com', at({ [WELL_KNOWN]: provider })), /https/);
  assert.deepEqual(asked, []);
  for (const bad of [{}, null, '<html>', { url: 7 }, { base: 7 }]) await assert.rejects(providerAt('example.com', at({ [WELL_KNOWN]: bad })), /does not answer as a Session Foundry provider\. Check the address\.$/);
  await assert.rejects(providerAt('example.com', at({ [WELL_KNOWN]: provider }, 301)), /does not answer/, 'a redirect is not followed');
  await assert.rejects(providerAt('example.com', at({ [WELL_KNOWN]: { url: 'http://api.example.com' } })), /https/);
  await assert.rejects(providerAt('abc.supabase.co', at({})), /run sf setup --provider supabase/, 'one that an older sf set up, or none');
});

test('a machine that signed in before there were addresses carries on, and an sf from then never takes its sign-in elsewhere', () => {
  const file = (name: string) => path.join(process.env.SF_STATE_DIR!, name);
  const mine = readFileSync(file('provider.json'));
  rmSync(file('provider.json'));
  const then = { url: 'https://abc.supabase.co', anonKey: 'sb_publishable_fake', email: 'dev@example.com', machineId: 'm-1', upload: { transcripts: 'all' } };
  writeFileSync(file('supabase.json'), JSON.stringify(then));
  const now = { address: 'https://abc.supabase.co/functions/v1/sf-api', email: 'dev@example.com', machineId: 'm-1', upload: { transcripts: 'all' as const } };
  assert.deepEqual(loadProvider(), now);
  assert.equal(moved(now, signedInAs(loadProvider(), { ...now })), false, 'signed in again, it is the same machine at the same place');
  saveProvider({ ...now, machineName: 'mini' });
  assert.deepEqual(loadProvider(), { ...now, machineName: 'mini' });
  assert.deepEqual(JSON.parse(readFileSync(file('supabase.json'), 'utf8')), then, 'so that going back to that sf works too');
  saveProvider({ ...now, address: 'https://sf.example.test' });
  assert.equal(existsSync(file('supabase.json')), false);
  writeFileSync(file('provider.json'), mine);
});

test('sf login --web signs in the web app on this computer, and leaves no code or key behind', async () => {
  const key = randomBytes(32);
  setSecret('content-key', key.toString('base64'));
  setSecret('access-token', `${Math.floor(Date.now() / 1000) + 3600} at-old`);
  const fake = fakePairing([]);
  let up = '';
  const seen = (async (u: any, i: any) => ((up += i?.body ?? ''), fake.fetchImpl(u, i))) as typeof fetch;
  assert.match(await webLink(connect(seen)!, 'http://localhost:3001'), /^http:\/\/localhost:3001\/auth\/callback\?ticket=magiclink\.\w+$/);
  assert.equal(fake.rows.length, 0);
  assert.ok(up && !up.includes(key.toString('base64')));
  for (const elsewhere of ['https://example.com', 'http://localhost.example.com:3000', 'http://localhost@example.com', 'x']) await assert.rejects(webLink(connect(seen)!, elsewhere), /on this computer/);
});

test('a machine keeps its id only for the same person at the same provider', () => {
  const before = { address: 'https://sf.example.test', email: 'Dev@example.com', machineId: 'm-1', machineName: 'mini', loginAt: '2026-12-01T00:00:00Z' };
  const now = { ...before, email: 'dev@example.com' };
  assert.deepEqual(signedInAs(before, now), now);
  assert.deepEqual(signedInAs(undefined, now), now);
  for (const other of [{ address: 'https://other.example.test' }, { email: 'eve@example.com' }]) {
    const r = signedInAs(before, { ...now, ...other });
    assert.deepEqual([r.machineId, r.loginAt, r.machineName], [undefined, undefined, 'mini']);
  }
});

test('a revoked machine that signs in again is a new one, with new keys and a name providers take', async () => {
  const fake = fakeSupabase();
  const rows = fake.tables.sf_machines;
  rows.push({ id: 'm-lost', name: 'mini', platform: 'test', revoked_at: '2026-12-01T00:00:00Z' }, { id: 'm-kept', name: 'studio', platform: 'test', revoked_at: null });
  const api = () => new Api({ address: 'https://sf.example.test' }, fake.impl);
  const cfg = (machineId: string, machineName?: string) => ({ address: 'https://sf.example.test', machineId, machineName });
  const secrets = () => ['device-key', 'seal-key'].map((s) => getSecret(s));
  setSecret('refresh-token', 'rt');
  for (const s of ['device-key', 'seal-key']) setSecret(s, 'of-the-revoked-machine');

  // One that isn't revoked stays who it is.
  assert.equal((await registerMachine(api(), cfg('m-kept', 'studio'))).machineId, 'm-kept');
  assert.deepEqual(secrets(), ['of-the-revoked-machine', 'of-the-revoked-machine']);
  // The revoked one: the database would take its old key under no other id, so the keys go with the id.
  const again = await registerMachine(api(), cfg('m-lost', 'mini'));
  assert.notEqual(again.machineId, 'm-lost');
  assert.equal(again.machineName, 'mini');
  assert.deepEqual(secrets(), [undefined, undefined]);
  assert.deepEqual(rows.slice(0, 3).map((r) => [r.id === again.machineId ? 'new' : r.id, r.name, Boolean(r.revoked_at)]), [['m-lost', 'mini', true], ['m-kept', 'studio', false], ['new', 'mini', false]]);
  // A first name is the host's, and a saved one is brought within what a name may be.
  assert.match((await registerMachine(api(), cfg('m-new'))).machineName!, /^[A-Za-z0-9_.-]{1,63}$/);
  assert.equal((await registerMachine(api(), cfg('m-new', "Dev's Mac mini"))).machineName, 'Dev-s-Mac-mini');
});

test('a key no machine vouches for is not used', async () => {
  const fake = fakePairing([{ id: 'm-old', name: 'old', device_key: 'x', device_key_tag: 'not-a-tag' }]);
  const code = newPairingCode();
  const { id, auth, wrap } = pairingSecrets(code);
  fake.rows.push({ id, auth_hash: createHash('sha256').update(auth).digest('hex'), wrapped_key: sealForPairing(randomBytes(32), wrap), machine: 'm-old' });
  const api = new Api({ address: 'https://sf.example.test' }, fake.fetchImpl);
  const r = await pairIn(api, code);
  assert.equal(r.email, 'me@example.test');
  assert.equal(r.key, undefined);
});

test('only the machine that made the code vouches for its key, not another one', async () => {
  const key = randomBytes(32);
  const pub = randomBytes(32).toString('base64');
  const fake = fakePairing([{ id: 'm-other', name: 'other', device_key: pub, device_key_tag: keyTag(deriveKeys(key), 'm-other', pub) }]);
  const code = newPairingCode();
  const { id, auth, wrap } = pairingSecrets(code);
  fake.rows.push({ id, auth_hash: createHash('sha256').update(auth).digest('hex'), wrapped_key: sealForPairing(key, wrap), machine: 'm-old' });
  const api = new Api({ address: 'https://sf.example.test' }, fake.fetchImpl);
  assert.equal((await pairIn(api, code)).key, undefined);
});

test('a provider that is too old for this sf says so, with what updates it', async () => {
  const cloud = fakeSupabase();
  const older = (address: string, more: object) => new Api({ address }, (async (url: any, init: any) => {
    if (!String(url).endsWith('session-foundry.json')) return cloud.impl(url, init);
    const said = await (await cloud.impl(url, init)).json();
    return Response.json({ ...said, operations: ['machines', 'pair_create'], ...more });
  }) as typeof fetch);
  await assert.rejects(pairIn(older('https://old.example.test', { package: 'session-foundry-provider-acme' }), newPairingCode()), /^Error: old\.example\.test is older than this sf: run sf setup --provider acme\.$/);
  // Somebody else's to update, and one that has no API at all.
  for (const at of ['https://older.example.test', 'https://api.example.test/functions/v1/sf-api']) {
    await assert.rejects(pairIn(older(at, { package: undefined }), newPairingCode()), /it has to be updated by whoever runs it\.$/);
  }
  const none = new Api({ address: 'https://abc.supabase.co/functions/v1/sf-api' }, (async () => new Response('{"message":"Requested function was not found"}', { status: 404 })) as typeof fetch);
  await assert.rejects(pairIn(none, newPairingCode()), /older than this sf: run sf setup --provider supabase\.$/);
});

test('what a provider says reaches the terminal without its control codes', async () => {
  const cloud = fakeSupabase();
  const api = new Api({ address: 'https://sf.example.test' }, (async (url: any, init: any) => (String(url).endsWith('session-foundry.json') ? cloud.impl(url, init)
    : Response.json({ code: 'invalid', message: 'No\x1b[2J\x1b]0;x\x07 such code.' }, { status: 400 }))) as typeof fetch);
  await assert.rejects(api.step('login_start', { email: 'dev@example.test' }), (err: Error) => err.message === 'No such code.');
});

test('an interrupted login leaves the current provider signed in, even after refreshing', async () => {
  setSecret('refresh-token', 'previous');
  const access = `${Math.floor(Date.now() / 1000) + 3600} previous-access`;
  setSecret('access-token', access);
  const cloud = fakeSupabase();
  const api = new Api({ address: 'https://other.example.test' }, async (url, init) => {
    if (String(url).endsWith('/login_finish')) return Response.json({ access_token: 'new', renew_token: 'pending', expires: new Date(1000).toISOString(), person: { id: 'user-1' } });
    if (!String(url).endsWith('/login_renew')) return cloud.impl(url as any, init as any);
    assert.deepEqual(JSON.parse(String(init?.body)), { renew_token: 'pending' });
    return Response.json({ access_token: 'fresh', renew_token: 'rotated', expires: new Date(Date.now() + 3600_000).toISOString(), person: { id: 'user-1' } });
  });
  api.signedIn(await api.step('login_finish', { email: 'dev@example.test', code: '123456' }));
  assert.equal(await api.accessToken(), 'fresh');
  assert.equal(getSecret('refresh-token'), 'previous');
  assert.equal(getSecret('access-token'), access);
  api.saveSession();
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
  const api = new Api({ address: 'https://sf.example.test' }, (async (url: any, init: any) => {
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

test('sf login takes background sync along to another provider, and leaves it alone otherwise', () => {
  const at = (address: string, machineId?: string) => ({ address, machineId });
  const here = at('https://sf.example.test', 'm-1');
  assert.equal(moved(undefined, here), false, 'the first sign-in');
  assert.equal(moved(at(here.address), here), false, 'nothing ran for a machine without an id');
  assert.equal(moved(here, { ...here }), false, 'signed in again: a session it hosts goes on');
  assert.equal(moved(here, at('https://other.example.test', 'm-2')), true);
  assert.equal(moved(here, at(here.address, 'm-2')), true, 'someone else, or registered again after a revoke');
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
  saveProvider({ address: 'http://127.0.0.1:9', machineId: 'm-1', machineName: 'here' }); // offline: it signs out here all the same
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
  saveProvider({ address: 'https://sf.example.test', machineId: 'm-1', machineName: 'here' });
  setSecret('refresh-token', 'rt');
  setSecret('content-key', randomBytes(32).toString('base64'));
  // No network is asked: sf.example.test would answer nothing, and nothing here waits for it.
  const sf = (...args: string[]) => spawnSync(process.execPath, [path.join(PACKAGE_ROOT, 'dist', 'cli', 'src', 'cli.js'), ...args], { encoding: 'utf8', input: '' });
  for (const args of [['machine'], ['browser'], ['app'], ['token', 'ci bot', '--action', 'sf:SaveSession'], ['rm', 'mini']]) {
    const r = sf('trust', ...args);
    assert.deepEqual([r.status, r.stdout], [1, ''], args.join(' '));
    assert.ok(r.stderr.includes(`own terminal: sf trust ${args.map((a) => (/ /.test(a) ? `'${a}'` : a)).join(' ')}`), r.stderr);
  }
  assert.match(sf('login', 'example.com').stderr, /own terminal: sf login example\.com/);
});
