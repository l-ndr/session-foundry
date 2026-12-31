import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fakeBin } from './fake-bin.js';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-accounts-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

const { addAccount, findAccount, listAccounts, removeAccount, renameAccount } = await import('../src/accounts.js');
const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { keyTag, nameTag } = await import('../src/remote/device.js');
const { RemoteService } = await import('../src/remote/service.js');
const { RemoteClient } = await import('../src/remote/client.js');
const { installHooks } = await import('../src/hooks.js');
const { savePolicy } = await import('../src/remote/policy.js');
const { Logins, parsePrompt } = await import('../src/remote/login.js');
const { record, remember, replies } = await import('../src/remote/replies.js');
const { readClaudeAuthStatus } = await import('../src/agents/claude.js');
const { readCodexAuthStatus } = await import('../src/agents/codex.js');
const { capture, checkAll, readReports, reportIsDue, sendReport } = await import('../src/auth.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const FAKE_LOGIN = fakeBin('fake-login.mjs');
const binaries = { claude: FAKE_LOGIN, codex: FAKE_LOGIN };
const home = process.env.SF_HOME_OVERRIDE!;
mkdirSync(path.join(home, '.claude'), { recursive: true });
mkdirSync(path.join(home, '.codex'), { recursive: true });

function deviceKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const x = (publicKey.export({ format: 'jwk' }) as { x: string }).x;
  return { privateKey, publicKey: Buffer.from(x, 'base64url').toString('base64') };
}
const keys = deriveKeys(newContentKey());
const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const dkB = deviceKey();
const machine = (id: string, name: string, dk: { publicKey: string }) => ({ id, name, name_tag: nameTag(keys, id, name), platform: 'test', last_seen: new Date().toISOString(), device_key: dk.publicKey, device_key_tag: keyTag(keys, id, dk.publicKey), revoked_at: null });

test('a sign-in replaced or closed before the prompt settles only its own request', { timeout: 5000 }, async () => {
  const ended: string[] = [];
  const logins = new Logins({ binaries, onEnd: (end) => ended.push(end.detail) });
  const acct = findAccount('claude');
  const old = assert.rejects(logins.start(acct), /replaced/);
  const next = assert.rejects(logins.start(acct), /sf stopped/);
  logins.closeAll();
  await Promise.all([old, next]);
  assert.equal(logins.busy, false);
  assert.deepEqual(ended, [], 'neither request had a link to finish');
});

test('sign-in state: read from what claude auth status and codex login status print', () => {
  // As printed by Claude Code 2.1.350 in a fresh config folder (exit 1).
  const out = JSON.stringify({ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', configDirectory: '/x', loginExpiresAt: null });
  assert.deepEqual(readClaudeAuthStatus(out, 1, '/nowhere'), { state: 'signed-out' });
  const inOut = 'warning first\n' + JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'dev@example.test', loginExpiresAt: '2027-01-01T00:00:00Z' });
  assert.deepEqual(readClaudeAuthStatus(inOut, 0, '/nowhere'), { state: 'signed-in', method: 'claude.ai', email: 'dev@example.test', expiresAt: '2027-01-01T00:00:00Z' });
  assert.equal(readClaudeAuthStatus('Segmentation fault', 139, '/nowhere').state, 'unknown');

  assert.deepEqual(readCodexAuthStatus('Not logged in\n', 1, '/nowhere'), { state: 'signed-out' });
  assert.deepEqual(readCodexAuthStatus('Logged in using ChatGPT\n', 0, '/nowhere'), { state: 'signed-in', method: 'chatgpt', email: undefined });
  // The API key line shows part of the key; none of it is kept.
  const key = ['sk', 'proj', 'abcd'].join('-');
  const r = readCodexAuthStatus(`API key configured - ${key}***wxyz\n`, 0, '/nowhere');
  assert.equal(r.method, 'api-key');
  assert.ok(!JSON.stringify(r).includes(key));
});

test('sign-in prompts: the link, and Codex code, are found only once complete', () => {
  // What Claude Code 2.1.350 printed through a pipe.
  const claude = "Opening browser to sign in…\nIf the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?z-XiCqbAKfBnR1\nPaste code here if prompted > ";
  assert.deepEqual(parsePrompt(claude, true), { url: 'https://claude.ai/oauth/authorize?z-XiCqbAKfBnR1' });
  assert.equal(parsePrompt("If the browser didn't open, visit:\nhttps://claude.ai/oauth/autho", true), undefined, 'cut off mid-link');
  const B = '\x1b[94m', R = '\x1b[0m';
  const codex = `1. Open this link in your browser and sign in to your account\n   ${B}https://auth.openai.com/codex/device${R}\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)${R}\n   ${B}WXYZ-98765${R}\n`;
  assert.deepEqual(parsePrompt(codex, false), { url: 'https://auth.openai.com/codex/device', code: 'WXYZ-98765' });
  assert.equal(parsePrompt(codex.slice(0, codex.indexOf('2.')), false), undefined, 'no code yet');
});

test('reports: each machine puts its accounts up encrypted, and they are read back', async () => {
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB));
  let states = await checkAll(binaries);
  assert.deepEqual(states.map((s) => `${s.agent}/${s.account}:${s.state}`).sort(), ['claude/default:signed-out', 'codex/default:signed-out']);
  assert.ok(reportIsDue());
  writeFileSync(path.join(home, '.claude', 'fake-signed-in'), 'dev@example.test');
  states = await checkAll(binaries);
  await sendReport(sb.api, keys, B, states);
  const row = fake.tables.sf_machines[0];
  assert.ok(row.accounts_at && !row.accounts.includes('dev@example.test'), 'stored encrypted');
  assert.ok(!reportIsDue(), 'not due right after');
  const [m] = await readReports(sb.api, keys);
  assert.equal(m.machine, 'mini');
  const c = m.accounts.find((a) => a.agent === 'claude')!;
  assert.equal(c.state, 'signed-in');
  assert.equal(c.email, 'dev@example.test');
  // Another content key can't read it.
  const [other] = await readReports(sb.api, deriveKeys(newContentKey()));
  assert.equal(other.accounts.length, 0);
  assert.ok(other.problem);
});

test('sign-in from another machine: Claude by link and code, Codex by device code', async () => {
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const conn = { api: sb().api, sb: sb(), keys, cfg: { url: 'https://abc.supabase.co', anonKey: 'anon', machineId: A } };
  const client = await new RemoteClient(conn).init();
  const mini = client.machine('mini');
  let reported = 0;
  const logs: string[] = [];
  const svc = new RemoteService(sb(), keys, dkB, B, { binaries, log: (s) => logs.push(s), report: async () => void reported++ });
  const pump = setInterval(() => void svc.tick().catch(() => undefined), 20);
  const look = (command: string, waitMs = 10_000) => replies(client, conn, { waitMs, pollMs: 20, only: [command], WebSocket: null });
  try {
    // Sign-ins come from your own machines with remote control off too: one machine looks after all.
    savePolicy({ enabled: false });
    // 1. Claude: the link comes back, shown once.
    let sent = await client.toMachine(mini, { kind: 'login', agent: 'claude' });
    remember(record(sent, 'login', { agent: 'claude' }));
    let [r] = await look(sent.row.id);
    assert.equal(r.state, 'waiting', r.text);
    assert.equal(r.login?.url, 'https://claude.ai/oauth/authorize?code=true&state=abc123');
    assert.equal(r.login?.paste, true);
    assert.match(r.text, /sf accounts login claude default --on mini --code/);
    assert.ok(svc.busy, 'the daemon stays while a sign-in waits');
    [r] = await look(sent.row.id, 0);
    assert.deepEqual([r.state, r.fresh], ['waiting', false], 'the link is still there, and not new twice');

    // 2. A wrong code: the sign-in fails, and says so.
    const bad = await client.toMachine(mini, { kind: 'login-code', agent: 'claude', code: 'bad-code' });
    remember(record(bad, 'login-code', { agent: 'claude' }));
    assert.equal((await look(bad.row.id))[0].state, 'done');
    [r] = await look(sent.row.id);
    assert.equal(r.state, 'error');
    assert.match(r.text, /wasn't accepted/);
    assert.doesNotMatch(r.text, /bad-code/);
    assert.equal(reported, 1, 'reported again after the sign-in ended');

    // 3. A code with no sign-in waiting is refused.
    const stray = await client.toMachine(mini, { kind: 'login-code', agent: 'claude', code: 'good-code' });
    remember(record(stray, 'login-code', { agent: 'claude' }));
    [r] = await look(stray.row.id);
    assert.equal(r.state, 'rejected');

    // 4. Again, with the right code.
    sent = await client.toMachine(mini, { kind: 'login', agent: 'claude' });
    remember(record(sent, 'login', { agent: 'claude' }));
    assert.equal((await look(sent.row.id))[0].state, 'waiting');
    const good = await client.toMachine(mini, { kind: 'login-code', agent: 'claude', code: 'good-code' });
    remember(record(good, 'login-code', { agent: 'claude' }));
    await look(good.row.id);
    [r] = await look(sent.row.id);
    assert.equal(r.state, 'done', `${r.text}\n${logs.join('\n')}`);
    assert.match(r.text, /claude\/default is signed in as user@example\.test/);
    assert.ok(!svc.busy);

    // 5. Codex: link and code, and it finishes by itself.
    sent = await client.toMachine(mini, { kind: 'login', agent: 'codex' });
    remember(record(sent, 'login', { agent: 'codex' }));
    [r] = await look(sent.row.id);
    assert.equal(r.state, 'waiting');
    assert.deepEqual([r.login?.url, r.login?.code, r.login?.paste], ['https://auth.openai.com/codex/device', 'ABCD-1234', false]);
    assert.match(r.text, /enter the code ABCD-1234/);
    [r] = await look(sent.row.id);
    assert.equal(r.state, 'done', r.text);

    // 6. A new account there, made on request.
    sent = await client.toMachine(mini, { kind: 'login', agent: 'codex', account: 'work', add: true });
    remember(record(sent, 'login', { agent: 'codex', account: 'work' }));
    [r] = await look(sent.row.id);
    assert.equal(r.state, 'waiting', r.text);
    assert.equal(r.rec.account, 'work');
    [r] = await look(sent.row.id);
    assert.equal(r.state, 'done', r.text);

    // 7. Only for an agent sf knows: an account of anything else would break every list of accounts there.
    const before = JSON.stringify(listAccounts());
    for (const agent of ['constructor', '__proto__', 'toString', 'gemini']) {
      sent = await client.toMachine(mini, { kind: 'login', agent: agent as 'claude', account: 'x1', add: true });
      remember(record(sent, 'login', { agent: agent as 'claude', account: 'x1' }));
      [r] = await look(sent.row.id);
      assert.deepEqual([r.state, r.text], ['rejected', 'mini refused: sf signs in claude and codex only'], agent);
    }
    assert.equal(JSON.stringify(listAccounts()), before);
    assert.ok(!existsSync(path.join(home, 'undefinedx1')), 'no folder was made for it');
  } finally {
    clearInterval(pump);
    svc.closeAll();
  }
});

test('sf upgrade --on: taken with remote control off, how it went comes back, other commands still refused', async () => {
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const conn = { api: sb().api, sb: sb(), keys, cfg: { url: 'https://abc.supabase.co', anonKey: 'anon', machineId: A } };
  const client = await new RemoteClient(conn).init();
  const mini = client.machine('mini');
  const { sealEvent } = await import('../src/remote/protocol.js');
  const { markPosted, upgradeOutcome } = await import('../src/remote/upgrade.js');
  let release: (code: number) => void = () => {};
  const ran: string[] = [];
  // Stands in for the sf upgrade process: it posts its own outcome, as remoteUpgrade does.
  const upgrade = (id: string) =>
    new Promise<number>((resolve) => {
      ran.push(id);
      release = async (code) => {
        if (code === 0) await sb().insert('sf_live', sealEvent(keys, dkB, B, id, upgradeOutcome({ from: '1.0.0', to: '1.1.0' }, { code: 0, output: 'Your Supabase project is up to date with this sf.\n' })));
        resolve(code);
      };
    });
  const svc = new RemoteService(sb(), keys, dkB, B, { binaries, upgrade });
  const pump = setInterval(() => void svc.tick().catch(() => undefined), 20);
  const look = (command: string, waitMs = 10_000) => replies(client, conn, { waitMs, pollMs: 20, only: [command], WebSocket: null });
  try {
    savePolicy({ enabled: false });
    const sent = await client.toMachine(mini, { kind: 'upgrade' });
    remember(record(sent, 'upgrade', {}));
    let [r] = await look(sent.row.id, 300);
    assert.equal(r.state, 'running', r.text);
    assert.equal(ran.length, 1);
    assert.ok(svc.busy, 'stays while the update runs');
    // A second one while it runs is refused.
    const again = await client.toMachine(mini, { kind: 'upgrade' });
    remember(record(again, 'upgrade', {}));
    [r] = await look(again.row.id);
    assert.equal(r.state, 'rejected');
    assert.match(r.text, /already being updated/);
    release(0);
    [r] = await look(sent.row.id);
    assert.equal(r.state, 'done', r.text);
    assert.match(r.text, /sf updated \(1\.0\.0 -> 1\.1\.0\)\. Your Supabase project is up to date/);
    assert.ok(svc.upgraded && !svc.busy);

    // One that stops before it could say how it went: the service says so.
    const third = await client.toMachine(mini, { kind: 'upgrade' });
    remember(record(third, 'upgrade', {}));
    await new Promise((ok) => setTimeout(ok, 200));
    release(1);
    [r] = await look(third.row.id);
    assert.equal(r.state, 'error');
    assert.match(r.text, /exit code 1/);

    // One that posted how it went, then was stopped with the service it reloaded: no error on top.
    const fourth = await client.toMachine(mini, { kind: 'upgrade' });
    remember(record(fourth, 'upgrade', {}));
    await new Promise((ok) => setTimeout(ok, 200));
    await sb().insert('sf_live', sealEvent(keys, dkB, B, ran.at(-1)!, upgradeOutcome({ from: '1.1.0', to: '1.2.0' }, { code: 0, output: '' })));
    markPosted(ran.at(-1)!);
    release(1);
    await new Promise((ok) => setTimeout(ok, 300));
    [r] = await look(fourth.row.id);
    assert.equal(r.state, 'done', r.text);
    assert.match(r.text, /sf updated \(1\.1\.0 -> 1\.2\.0\)/);
    assert.equal(fake.tables.sf_live.filter((x: any) => x.session_id === ran.at(-1)).length, 1, 'only the outcome it posted');
    assert.equal(existsSync(path.join(process.env.SF_STATE_DIR!, `${ran.at(-1)}.posted`)), false, 'cleaned up');

    // Remote control off still refuses everything else.
    const start = await client.start(mini, { agent: 'claude', dir: tmp, text: 'hi' });
    remember(record(start, 'start', { agent: 'claude' }));
    [r] = await look(start.row.id);
    assert.equal(r.state, 'rejected');
    assert.match(r.text, /sf remote on/);
  } finally {
    clearInterval(pump);
    svc.closeAll();
  }
});

test('an update reports what changed, and the new build\'s last words', async () => {
  const { upgradeOutcome } = await import('../src/remote/upgrade.js');
  assert.deepEqual(upgradeOutcome(undefined, { code: 0, output: '' }), { k: 'done', text: 'sf was up to date.' });
  assert.deepEqual(upgradeOutcome({ from: 'a1', to: 'b2' }, { code: 1, output: 'step\nSupabase said no\n' }), { k: 'error', text: 'sf updated (a1 -> b2), then: step Supabase said no' });
  assert.deepEqual(upgradeOutcome(undefined, undefined, new Error('has local changes')), { k: 'error', text: 'sf upgrade failed: has local changes' });
});

test('an account whose folder is away for a while keeps its name', () => {
  const dir = path.join(process.env.SF_HOME_OVERRIDE!, 'disk', 'work');
  addAccount('codex', 'office', dir);
  const names = () => listAccounts().filter((a) => a.agent === 'codex').map((a) => a.name);
  renameSync(dir, `${dir}-away`);
  // Another account turns up meanwhile, which writes the list again.
  mkdirSync(path.join(process.env.SF_HOME_OVERRIDE!, '.codex-new', 'sessions'), { recursive: true });
  assert.ok(names().includes('new') && !names().includes('office'));
  renameSync(`${dir}-away`, dir);
  assert.ok(names().includes('office'));
  // Gone for good, its name is free again.
  rmSync(dir, { recursive: true });
  addAccount('codex', 'office', path.join(process.env.SF_HOME_OVERRIDE!, 'elsewhere'));
  assert.equal(names().filter((n) => n === 'office').length, 1);
});

test("an account's name can't lead its folder elsewhere", () => {
  for (const bad of ['../x', 'a/b', 'a b', '-x', '.x', '', 'x;y']) assert.throws(() => addAccount('claude', bad), /can't be an account's name/);
  // Nor is there an account of an agent sf doesn't know: listing the accounts would fail from then on.
  for (const agent of ['constructor', '__proto__', 'gemini']) assert.throws(() => addAccount(agent as 'claude', 'x1'), /sf knows claude and codex accounts only/);
  assert.ok(listAccounts().every((a) => a.agent === 'claude' || a.agent === 'codex'));
  const made = addAccount('claude', 'side.project_2');
  assert.equal(made.dir, path.join(home, '.claude-side.project_2'));
  assert.throws(() => renameAccount('claude', 'side.project_2', '../x'), /can't be an account's name/);
  renameAccount('claude', 'side.project_2', 'side');
  assert.equal(findAccount('claude', 'side').dir, made.dir);
});

test('an account taken off the list stays off, its folder stays, and adding it brings it back', () => {
  const { dir } = addAccount('claude', 'gone');
  mkdirSync(path.join(dir, 'projects'));
  const names = () => listAccounts().filter((a) => a.agent === 'claude').map((a) => a.name);
  removeAccount('claude', 'gone');
  assert.ok(!names().includes('gone') && existsSync(path.join(dir, 'projects')));
  assert.throws(() => findAccount('claude', 'gone'), /sf accounts add claude gone/);
  assert.throws(() => removeAccount('claude', 'gone'), /No claude account named/);
  // Its name is free meanwhile.
  addAccount('claude', 'spare');
  renameAccount('claude', 'spare', 'gone');
  renameAccount('claude', 'gone', 'spare');
  assert.equal(addAccount('claude', 'gone').dir, dir);
  assert.equal(names().filter((n) => n === 'gone').length, 1);
});

test('accounts are renamed and taken off from another machine, with remote control on there', async () => {
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const conn = { api: sb().api, sb: sb(), keys, cfg: { url: 'https://abc.supabase.co', anonKey: 'anon', machineId: A } };
  const client = await new RemoteClient(conn).init();
  let reported = 0;
  const svc = new RemoteService(sb(), keys, dkB, B, { binaries, report: async () => void reported++ });
  const ask = async (account: string, to?: string) => {
    const sent = await client.toMachine(client.machine('mini'), { kind: 'account', agent: 'claude', account, ...(to !== undefined && { to }) });
    remember(record(sent, 'account', { agent: 'claude', account }));
    await svc.tick();
    const [r] = await replies(client, conn, { waitMs: 0, only: [sent.row.id], WebSocket: null });
    return `${r.state}: ${r.text}`;
  };
  const { dir } = addAccount('claude', 'far');
  const settings = path.join(dir, 'settings.json');
  savePolicy({ enabled: false });
  assert.match(await ask('far', 'near'), /^rejected: .*turned off/);
  savePolicy({ enabled: true, terminals: true });
  installHooks();
  assert.match(readFileSync(settings, 'utf8'), /hooks/);
  assert.match(await ask('far', '../x'), /^rejected: .*can't be an account's name/);
  assert.equal(await ask('far', 'near'), 'done: Renamed claude/far to claude/near.');
  assert.match(await ask('near'), /^done: Took claude\/near off the list/);
  assert.match(await ask('near'), /^rejected: .*No claude account named "near"/);
  assert.equal(reported, 2);
  assert.ok(existsSync(dir) && !('hooks' in JSON.parse(readFileSync(settings, 'utf8'))), "sf's hooks are out of it");
  svc.closeAll();
});

test('a folder of another program is no account, and one that is an account is not added twice', () => {
  mkdirSync(path.join(home, '.claude-mem'), { recursive: true });
  mkdirSync(path.join(home, '.claude-team', 'projects'), { recursive: true });
  const names = listAccounts().filter((a) => a.agent === 'claude').map((a) => a.name);
  assert.ok(!names.includes('mem') && names.includes('team'));
  assert.throws(() => addAccount('claude', 'other', path.join(home, '.claude-team')), /account "team" already.*sf accounts rename claude team other/);
});

test('a link to an account\'s folder is no second account; the default folder is found first, then the others by name', { skip: process.platform === 'win32' && 'links need a permission there' }, () => {
  const before = { home: process.env.SF_HOME_OVERRIDE, state: process.env.SF_STATE_DIR };
  const h = path.join(tmp, 'links');
  Object.assign(process.env, { SF_HOME_OVERRIDE: h, SF_STATE_DIR: path.join(h, 'state') });
  try {
    for (const d of ['.claude-b/projects', '.codex/sessions', 'elsewhere/codex-lab/sessions']) mkdirSync(path.join(h, d), { recursive: true });
    // Two names for one folder, two for the default one, and a link to a folder that has no other name.
    symlinkSync(path.join(h, '.claude-b'), path.join(h, '.claude-a'));
    symlinkSync(path.join(h, '.codex'), path.join(h, '.codex-link'));
    symlinkSync(path.join(h, 'elsewhere', 'codex-lab'), path.join(h, '.codex-lab'));
    const all = () => listAccounts().map((a) => `${a.agent}/${a.name} ${path.relative(h, a.dir)}`);
    const want = ['claude/a .claude-a', 'codex/default .codex', 'codex/lab .codex-lab'];
    assert.deepEqual(all(), want);
    assert.deepEqual(all(), want, 'the same from the saved list');

    // Added by hand through its other name, it is the account it already is.
    assert.throws(() => addAccount('claude', 'other', path.join(h, '.claude-b')), /claude account "a" already.*sf accounts rename claude a other/);
    assert.throws(() => addAccount('codex', 'other', path.join(h, '.codex-link')), /codex account "default" already/);

    // The default folder, made a link to an account sf knows: no new account, and that one is the default.
    mkdirSync(path.join(h, '.claude-z', 'projects'), { recursive: true });
    assert.equal(findAccount('claude').name, 'a');
    symlinkSync(path.join(h, '.claude-z'), path.join(h, '.claude'));
    assert.deepEqual(all(), ['claude/a .claude-a', 'codex/default .codex', 'codex/lab .codex-lab', 'claude/z .claude-z']);
    assert.equal(findAccount('claude').name, 'z');
  } finally {
    Object.assign(process.env, { SF_HOME_OVERRIDE: before.home, SF_STATE_DIR: before.state });
  }
});

test('an agent that never answers is given up on, whatever it started', { skip: process.platform === 'win32' }, async () => {
  const start = Date.now();
  // The sleep holds the output open after the shell is gone.
  const r = await capture({ command: 'sh', args: ['-c', 'sleep 5 & wait'], env: {} }, undefined, 200);
  assert.ok(Date.now() - start < 3000);
  assert.deepEqual(r, { out: 'sh did not answer in time', code: 127 });
});
