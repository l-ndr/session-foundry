import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { unreadable } from './unreadable.js';

/**
 * The scheduled upload (sf-check --sync, cli/native/src/work.rs), the one way
 * sessions go up: redacted, slimmed, titles and messages in records and files
 * that sf's readers (Node) read back, carrying on from its own sync-state.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-native-sync-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state-node');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { newContentKey, readText } = await import('../src/sync/crypto.js');
/** Content is stored readable: anything else is a failure. */
const plain = (stored: string) => readText(stored);
const { Api } = await import('../src/sync/api.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { pull, remoteMessages, remoteSessions } = await import('../src/sync/engine.js');
const { cloudSearch } = await import('../src/sync/search.js');
const { listAccounts, removeAccount } = await import('../src/accounts.js');
const { nativeCheck, NATIVE_VERSION, runnerLines } = await import('../src/sync/daemon.js');
const { nodePath } = await import('../src/util.js');
const { fakeSupabase } = await import('./fake-supabase.js');
const { asked } = await import('./fake-api.js');
const { serve } = await import('./upload.js');

// Readers here (Node) sign in with this.
setSecret('refresh-token', 'rt');

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const BIN = nativeCheck();
const skip = !BIN && 'not built; npm run native';
const RUST_STATE = path.join(tmp, 'state-rust');
const home = process.env.SF_HOME_OVERRIDE!;
const contentKey = newContentKey();
// Built here so secret scanners don't flag the repo.
const ghToken = 'ghp' + '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8xx';
const shellSecret = 'shell-only-' + 'Qx7vR2mK9pL4';

function sessions() {
  const claude = path.join(home, '.claude', 'projects', '-home-dev-acme-app');
  mkdirSync(claude, { recursive: true });
  const file = path.join(claude, '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
  cpSync(path.join(FIX, '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl'), file);
  appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'zz', parentUuid: '00000000-0000-4000-8000-000000000013', message: { role: 'user', content: `my token ${ghToken} and ${shellSecret}` }, sessionId: 'x', timestamp: '2026-12-01T09:00:13.000Z' }) + '\n');
  const codex = path.join(home, '.codex', 'sessions', '2026', '12', '02');
  mkdirSync(codex, { recursive: true });
  const rollout = path.join(codex, 'rollout-2026-12-02T10-00-00-019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f.jsonl');
  cpSync(path.join(FIX, path.basename(rollout)), rollout);
  const old = new Date(Date.now() - 3600_000);
  for (const f of [file, rollout]) utimesSync(f, old, old);
  return { file, rollout, old };
}

function state(dir: string, url: string, machineId: string, transcripts: 'all' | 'off' = 'all') {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, 'provider.json'), JSON.stringify({ address: url, machineId, upload: { transcripts } }), { mode: 0o600 });
  const was = process.env.SF_STATE_DIR;
  process.env.SF_STATE_DIR = dir;
  setSecret('refresh-token', 'rt');
  setSecret('content-key', contentKey.toString('base64'));
  process.env.SF_STATE_DIR = was;
}

/** Runs sf-check without blocking, so the fake Supabase in this process can answer it. */
function runBin(args: string[], env: Record<string, string>): Promise<string> {
  return new Promise((ok, fail) =>
    execFile(BIN!, ['--sync', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH!, SF_CREDSTORE: 'file', SF_HOME_OVERRIDE: home, ...env } }, (err, stdout, stderr) =>
      err ? fail(new Error(`${err.message}\n${stderr}`)) : ok(stdout),
    ),
  );
}

function runRust(env: Record<string, string> = {}) {
  return runBin([RUST_STATE], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home, ...env });
}

/** Everything a reader gets back: titles, messages, search, and the whole transcript. */
async function readBack(api: InstanceType<typeof Api>) {
  const out: any[] = [];
  for (const e of (await remoteSessions(api, 'reader')).sort((a, b) => a.agent.localeCompare(b.agent))) {
    const was = process.env.SF_STATE_DIR;
    process.env.SF_STATE_DIR = path.join(tmp, `pull-${out.length}-${Math.random()}`);
    const file = await pull(api, e);
    process.env.SF_STATE_DIR = was;
    out.push({
      agent: e.agent,
      title: e.title,
      cwd: e.cwd,
      messages: (await remoteMessages(api, e)).events,
      transcript: readFileSync(file, 'utf8'),
    });
  }
  return out;
}

test('the scheduled upload: redacted, readable, read back by sf, and only what changed', { skip }, async () => {
  const { file } = sessions();
  // Only the login shell knows this one; it must be redacted all the same.
  writeFileSync(path.join(home, '.profile'), `export SF_TEST_ONLY_TOKEN=${shellSecret}\n`);
  const rustFake = fakeSupabase();
  const rustServer = await serve(rustFake);
  try {
    state(RUST_STATE, rustServer.url, 'm-1');
    await runRust({ ENV: path.join(home, '.profile') });
    const daemon = JSON.parse(readFileSync(path.join(RUST_STATE, 'daemon.json'), 'utf8'));
    assert.equal(daemon.state, 'up to date');
    assert.equal(rustFake.files.size, 2);
    const everything = JSON.stringify(rustFake.tables) + [...rustFake.files.values()].map((b) => b.toString('latin1')).join('');
    // Readable, so Supabase can search it, with secrets redacted.
    // (The login shell's secret is checked below, where there is a login shell.)
    assert.ok(everything.includes('login bug'), 'records are readable');
    assert.ok(!everything.includes('ghp_a1B2'), 'Supabase saw the token');
    assert.ok(rustFake.tables.sf_machines.length === 0 || rustFake.tables.sf_machines[0].last_seen);
    assert.match(readFileSync(path.join(RUST_STATE, 'schedule'), 'utf8'), /^since\t\d+\nsoon\t\d+\nlate\t\d+\n/);

    const rustApi = new Api({ address: rustServer.url }, fetch);
    const fromRust = await readBack(rustApi);
    assert.equal(fromRust.length, 2);
    assert.deepEqual(fromRust.map((x) => x.agent), ['claude', 'codex']);
    assert.ok(fromRust[0].transcript.includes('[REDACTED:github_token]'));
    if (process.platform !== 'win32') assert.ok(!fromRust[0].transcript.includes(shellSecret), 'a secret set only in the login shell was redacted');
    assert.ok(fromRust[0].messages.some((m: any) => /login bug/.test(m.text)));
    assert.ok((await cloudSearch(rustApi, 'login')).hits.length > 0);
    const before = rustFake.requests.length;
    assert.doesNotMatch(await runRust(), /pushed/);
    assert.deepEqual(asked(rustFake.requests.slice(before)).filter((op) => op !== 'login_renew' && op !== 'beat'), [], 'nothing new: nothing uploaded');

    // One new line: one replaced file.
    appendFileSync(file, JSON.stringify({ parentUuid: 'zz', type: 'user', uuid: 'n1', message: { role: 'user', content: 'thanks, also add a test' }, sessionId: 'x', timestamp: '2026-12-01T09:01:00.000Z' }) + '\n');
    utimesSync(file, new Date(), new Date(Date.now() - 1800_000));
    const files = rustFake.files.size;
    await runRust();
    assert.equal(rustFake.files.size, files);
    const after = await readBack(rustApi);
    assert.ok(after[0].transcript.endsWith('"content":"thanks, also add a test"},"sessionId":"x","timestamp":"2026-12-01T09:01:00.000Z"}\n'));
  } finally {
    process.env.SF_STATE_DIR = path.join(tmp, 'state-node');
    rustServer.close();
  }
});

test('how far a session is: its plan or latest step, redacted, sent only when something changed', { skip }, async () => {
  const fake = fakeSupabase();
  const server = await serve(fake);
  const dir = path.join(tmp, 'state-progress');
  const was = process.env.SF_STATE_DIR;
  const { file, rollout } = sessions();
  try {
    writeFileSync(path.join(home, '.profile'), `export SF_TEST_ONLY_TOKEN=${shellSecret}\n`);
    state(dir, server.url, 'm-1');
    const go = (env = {}) => runBin([dir], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home, ENV: path.join(home, '.profile'), ...env });
    await go();
    const row = () => fake.tables.sf_sessions.find((r: any) => r.agent === 'claude');
    const shown = () => JSON.parse(plain(row().progress));
    const now = () => new Date().toISOString();
    const line = (type: string, message: object, more = {}) => appendFileSync(file, JSON.stringify({ type, uuid: `p${Math.random()}`, message, timestamp: now(), ...more }) + '\n');
    const tool = (name: string, input: object) => line('assistant', { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `t${Math.random()}`, name, input }] });

    line('user', { role: 'user', content: 'fix the form' });
    tool('Bash', { command: `curl -H "x: ${ghToken}" https://x.example/${shellSecret}` });
    await go({ SF_PROGRESS: '1' });
    assert.match(shown().last, /curl.*REDACTED/);
    assert.ok(row().progress_at && shown().since);
    if (process.platform !== 'win32') assert.ok(!JSON.stringify(fake.tables).includes(shellSecret), 'a secret set only in the login shell was redacted');
    assert.ok(!JSON.stringify(fake.requests).includes(ghToken));

    // One that the cut to a line would go through: no half of it either.
    tool('Bash', { command: `echo ${'a word '.repeat(14)}${ghToken}` });
    await go({ SF_PROGRESS: '1' });
    assert.match(shown().last, /a word \[REDACTED/);
    assert.ok(!JSON.stringify(fake.requests).includes(ghToken.slice(0, 8)));

    const told = () => fake.requests.filter((r) => r.url.endsWith('/beat')).flatMap((r) => r.body.progress ?? []);
    const n = told().length;
    await go({ SF_PROGRESS: '1' });
    assert.equal(told().length, n, 'nothing written since: nothing sent');

    tool('TodoWrite', { todos: [{ content: 'read it', status: 'completed' }, { content: 'write the tests', status: 'in_progress' }, { content: 'run them', status: 'pending' }] });
    await go({ SF_PROGRESS: '1' });
    assert.deepEqual(shown().plan, [{ text: 'read it', state: 'done' }, { text: 'write the tests', state: 'doing' }, { text: 'run them', state: 'todo' }]);
    assert.equal(shown().last, undefined, 'the plan says what it is at');
    tool('Read', { file_path: '/app/form.ts' });
    await go({ SF_PROGRESS: '1' });
    assert.deepEqual(Object.keys(told().at(-1)).sort(), ['id', 'progress_at'], 'only that it moved');

    const replied = () => fake.tables.sf_messages.some((m: any) => plain(m.body)?.includes('All done.'));
    const uploads = () => fake.requests.filter((r) => r.url.endsWith('/store_write')).length;
    const before = uploads();
    line('assistant', { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All done.' }] });
    await go({ SF_PROGRESS: '1', SF_PEEK: '1' });
    assert.ok(replied() && uploads() > before, 'the reply goes up with the end of its turn, before it listens for commands');
    assert.deepEqual([row().progress_at, shown().since, shown().plan.length], [null, undefined, 3], 'the turn is over; the plan stays as far as it got');

    // The turn is over, but Claude Code says that what it left running goes on: at work, however long it writes nothing.
    const open = path.join(home, '.claude', 'sessions', `${process.pid}.json`);
    mkdirSync(path.dirname(open), { recursive: true });
    const says = (status: string, pid = process.pid) => writeFileSync(open, JSON.stringify({ pid, sessionId: path.basename(file, '.jsonl'), status }));
    says('shell');
    const long = new Date(Date.now() - 3 * 3600_000);
    utimesSync(file, long, long);
    await go({ SF_PROGRESS: '1' });
    assert.ok(Date.now() - Date.parse(row().progress_at) < 60_000, 'confirmed now');
    assert.ok(shown().moved && shown().since, 'and when it really last moved');
    const confirmed = told().length;
    await go({ SF_BEAT: '1' });
    assert.equal(told().length, confirmed, 'confirmed a moment ago: not sent again');
    // Signed in as another machine: its own row hears of it too.
    row().progress = row().progress_at = null;
    const saved = path.join(dir, 'progress-state.json');
    writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, 'utf8')), machine: 'm-before' }));
    utimesSync(file, new Date(), new Date());
    await go({ SF_PROGRESS: '1' });
    assert.ok(row().progress && row().progress_at);
    says('idle');
    await go({ SF_BEAT: '1' });
    assert.equal(row().progress_at, null, 'the heartbeat sees that it ended, though the transcript did not change');
    says('shell', spawnSync(process.execPath, ['-e', '']).pid);
    await go({ SF_PROGRESS: '1' });
    assert.equal(row().progress_at, null, 'left behind by a crash: nobody is there');

    // Closed in the middle of a turn, which its transcript doesn't say. While it is open, the turn goes on.
    line('user', { role: 'user', content: 'now deploy it' });
    tool('Bash', { command: 'npm run deploy' });
    says('busy');
    await go({ SF_PROGRESS: '1' });
    assert.ok(row().progress_at);
    rmSync(open);
    await go({ SF_BEAT: '1' });
    assert.equal(row().progress_at, null, 'nobody has it open: no turn runs');

    // It stands at a prompt, in the middle of a turn: Claude Code says so, and its last step is what it asks for.
    line('user', { role: 'user', content: 'and publish it' });
    tool('Bash', { command: 'npm publish' });
    says('waiting');
    await go({ SF_PROGRESS: '1' });
    assert.deepEqual([shown().needs, Boolean(shown().moved)], ['npm publish', true]);
    rmSync(path.dirname(open), { recursive: true });

    // One in the background wrote down what it needs, which its reply doesn't say as a question. It is redacted like the rest.
    line('assistant', { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'I am stuck.' }] });
    const job = path.join(home, '.claude', 'jobs', 'a1', 'state.json');
    mkdirSync(path.dirname(job), { recursive: true });
    const needs = (text: string | undefined) => writeFileSync(job, JSON.stringify({ sessionId: path.basename(file, '.jsonl'), needs: text, updatedAt: now() }));
    needs(`a login for ${ghToken}`);
    await go({ SF_PROGRESS: '1' });
    assert.deepEqual([shown().needs, row().progress_at], ['a login for [REDACTED:github_token]', null]);
    // Answered in another way than through that job, whose file stays as it was: no longer needed.
    line('user', { role: 'user', content: 'done, go on' });
    line('assistant', { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Published.' }] });
    await go({ SF_PROGRESS: '1' });
    assert.equal(shown().needs, undefined);
    // Written down with nothing new in the transcript, of a session that was quiet long before the first look.
    needs('a second pair of eyes');
    utimesSync(file, long, long);
    const seen = JSON.parse(readFileSync(saved, 'utf8'));
    delete seen.sessions[file];
    writeFileSync(saved, JSON.stringify(seen));
    await go({ SF_PROGRESS: '1' });
    assert.equal(shown().needs, 'a second pair of eyes');
    // However long ago it was: remembered, so that it isn't read and sent again every minute.
    const old = new Date(Date.now() - 5 * 86_400_000);
    utimesSync(file, old, old);
    needs('a third pair of eyes');
    await go({ SF_PROGRESS: '1' });
    assert.deepEqual([shown().needs, JSON.parse(readFileSync(saved, 'utf8')).sessions[file].waits], ['a third pair of eyes', true]);
    const once = told().length;
    await go({ SF_PROGRESS: '1' });
    assert.equal(told().length, once);
    rmSync(path.dirname(path.dirname(job)), { recursive: true });

    const codex = fake.tables.sf_sessions.find((r: any) => r.agent === 'codex');
    assert.equal(codex.progress_at ?? null, null, 'one that ended before is not at work');
  } finally {
    process.env.SF_STATE_DIR = was;
    server.close();
    rmSync(file, { force: true });
    rmSync(rollout, { force: true });
  }
});

test('what Claude says after a turn that ended is a reply of its own, and leaves the one before as it was', { skip }, async () => {
  const fake = fakeSupabase();
  const server = await serve(fake);
  const was = process.env.SF_STATE_DIR;
  const { file, rollout, old } = sessions();
  try {
    writeFileSync(path.join(home, '.profile'), `export SF_TEST_ONLY_TOKEN=${shellSecret}\n`);
    const dir = path.join(tmp, 'state-goes-on');
    state(dir, server.url, 'm-1');
    const go = () => runBin([dir], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home, ENV: path.join(home, '.profile') });
    let parent = 'zz';
    let at = 20;
    const add = (type: string, message: object) => {
      const uuid = `g${at}`;
      appendFileSync(file, JSON.stringify({ type, uuid, parentUuid: parent, message, sessionId: 'x', timestamp: `2026-12-01T09:00:${at++}.000Z` }) + '\n');
      parent = uuid;
      utimesSync(file, old, new Date(old.getTime() + at * 1000));
    };
    const reply = (id: string, text: string) => add('assistant', { id, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] });
    const said = () => {
      const id = fake.tables.sf_sessions.find((r: any) => r.agent === 'claude').id;
      return fake.tables.sf_messages.filter((m: any) => m.session_id === id).sort((a: any, b: any) => a.seq - b.seq).map((m: any) => JSON.parse(plain(m.body))).map((m: any) => `${m.role}: ${m.text}`).slice(-4);
    };
    add('user', { role: 'user', content: 'what is going on?' });
    reply('r1', 'Three things.');
    reply('r1', 'Three things, and here they are.'); // one reply on two lines
    await go();
    // Uploaded in between, so the next run has to know that the turn had ended.
    reply('r2', 'The watch is running again.');
    await go();
    const all = ['user: what is going on?', 'assistant: Three things, and here they are.', 'assistant: The watch is running again.'];
    assert.deepEqual(said().slice(-3), all);
    add('user', { role: 'user', content: 'thanks' });
    await go();
    assert.deepEqual(said(), [...all, 'user: thanks']);
  } finally {
    process.env.SF_STATE_DIR = was;
    server.close();
    rmSync(file, { force: true });
    rmSync(rollout, { force: true });
  }
});

test('a large session goes up without its transcript, and in full once allowed', { skip }, async () => {
  const fake = fakeSupabase();
  const server = await serve(fake);
  const was = process.env.SF_STATE_DIR;
  try {
    const { file, rollout } = sessions();
    writeFileSync(path.join(home, '.profile'), `export SF_TEST_ONLY_TOKEN=${shellSecret}\n`);
    const dir = path.join(tmp, 'state-large');
    state(dir, server.url, 'm-1');
    // Over 1 KB: both fixtures; the Codex one is allowed, the Claude one is held.
    const cfg = JSON.parse(readFileSync(path.join(dir, 'provider.json'), 'utf8'));
    const upload = { allow: [rollout], transcripts: 'all' as const };
    writeFileSync(path.join(dir, 'provider.json'), JSON.stringify({ ...cfg, upload }));
    await runBin([dir], { SF_SERVICE: '1', SF_MAX_MB: '0.001', SHELL: '/bin/sh', HOME: home, ENV: path.join(home, '.profile') });
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'daemon.json'), 'utf8')).state, 'up to date; 1 large session synced without the transcript (sf sync --dry-run names them)');
    const chunks = (f: typeof fake) => Object.fromEntries(f.tables.sf_sessions.map((r: any) => [r.agent, Boolean(r.chunks)]));
    assert.deepEqual(chunks(fake), { claude: false, codex: true });

    // Allowed: sf-check uploads the whole transcript.
    writeFileSync(path.join(dir, 'provider.json'), JSON.stringify({ ...cfg, upload: { ...upload, allow: [rollout, file] } }));
    await runBin([dir], { SF_SERVICE: '1', SF_MAX_MB: '0.001', SHELL: '/bin/sh', HOME: home, ENV: path.join(home, '.profile') });
    assert.deepEqual(chunks(fake), { claude: true, codex: true });
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'daemon.json'), 'utf8')).state, 'up to date');
  } finally {
    process.env.SF_STATE_DIR = was;
    server.close();
  }
});

test('by default what the console shows goes up, redacted, and no transcript', { skip }, async () => {
  const fake = fakeSupabase();
  const server = await serve(fake);
  const was = process.env.SF_STATE_DIR;
  try {
    const { file, old } = sessions();
    // The file printed by a command, and the command itself, hold secrets.
    const at = { sessionId: 'x', timestamp: '2026-12-01T09:00:14.000Z' };
    appendFileSync(file, [
      { type: 'assistant', uuid: 'c1', parentUuid: 'zz', ...at, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't9', name: 'Bash', input: { command: `curl -H 'x: ${ghToken}'` } }] } },
      { type: 'user', uuid: 'c2', parentUuid: 'c1', ...at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't9', content: `ok ${ghToken} ${shellSecret}` }] } },
    ].map((l) => JSON.stringify(l) + '\n').join(''));
    utimesSync(file, old, old);
    writeFileSync(path.join(home, '.profile'), `export SF_TEST_ONLY_TOKEN=${shellSecret}\n`);
    const dir = path.join(tmp, 'state-console');
    state(dir, server.url, 'm-1', 'off');
    await runBin([dir], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home, ENV: path.join(home, '.profile') });
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'daemon.json'), 'utf8')).state, 'up to date');
    assert.equal(fake.files.size, 0);

    const rows = fake.tables.sf_sessions.map((r: any) => ({ ...r, meta: JSON.parse(plain(r.meta)) }));
    assert.ok(rows.length === 2 && rows.every((r: any) => r.meta.local && !('chunks' in r)));
    const rustApi = new Api({ address: server.url }, fetch);
    for (const e of await remoteSessions(rustApi, 'reader')) assert.ok((await remoteMessages(rustApi, e)).events.length > 0);

    // The steps in between go up as readable rows, so what a command printed is redacted there too.
    const steps = fake.tables.sf_steps.map((r: any) => plain(r.body)).join('\n');
    assert.ok(steps.includes('"kind":"tool_call"') && steps.includes('"kind":"tool_result"'));
    assert.ok(steps.includes('[REDACTED:github_token]') && !steps.includes('ghp_a1B2'));
    // Windows has no login shell to read, as in the tests above.
    if (process.platform !== 'win32') assert.ok(!steps.includes(shellSecret), 'a secret set only in the login shell was redacted');
  } finally {
    process.env.SF_STATE_DIR = was;
    server.close();
  }
});

test('the native upload refuses plain http to anything but this machine', { skip }, () => {
  const dir = path.join(tmp, 'state-insecure');
  state(dir, 'http://example.com', 'm-1');
  const r = spawnSync(BIN!, ['--sync', dir], { encoding: 'utf8', env: { PATH: process.env.PATH!, SF_CREDSTORE: 'file', SF_HOME_OVERRIDE: home } });
  assert.equal(r.status, 0);
  assert.match(readFileSync(path.join(dir, 'daemon.json'), 'utf8'), /https/);
});

test('with remote control on, the upload hands over to Node only when the hourly account report is due', { skip }, async () => {
  const fake = fakeSupabase();
  const server = await serve(fake);
  try {
    sessions();
    const dir = path.join(tmp, 'state-remote');
    state(dir, server.url, 'm-1');
    writeFileSync(path.join(dir, 'remote.json'), JSON.stringify({ enabled: true }));
    const work = path.join(tmp, 'work.mjs');
    writeFileSync(work, `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.SF_STATE_DIR + '/handed.json', JSON.stringify({ argv: process.execArgv }));\n`);
    await runBin([`--node=${process.execPath}`, `--work=${work}`, '--node-flag=--max-semi-space-size=2', dir], {});
    assert.ok(fake.files.size > 0, 'uploaded first');
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'handed.json'), 'utf8')), { argv: ['--max-semi-space-size=2'] });
    // Reported a moment ago: commands come through the per-minute peek, so Node isn't started.
    rmSync(path.join(dir, 'handed.json'));
    writeFileSync(path.join(dir, 'accounts-reported.json'), JSON.stringify({ at: Date.now(), print: '' }));
    await runBin([`--node=${process.execPath}`, `--work=${work}`, dir], {});
    assert.equal(existsSync(path.join(dir, 'handed.json')), false);
    const late = Number(/^late\t(\d+)/m.exec(readFileSync(path.join(dir, 'schedule'), 'utf8'))![1]);
    assert.ok(late - Date.now() > 30 * 60_000, 'no need to come back in 5 minutes for commands');
  } finally {
    server.close();
  }
});

test('the runner starts the native upload, with what it needs to hand over to Node', { skip }, () => {
  const lines = runnerLines();
  assert.equal(lines[0], BIN);
  assert.deepEqual(lines.slice(1, 3), ['--sync', process.env.SF_STATE_DIR]);
  assert.ok(lines.includes(`--node=${nodePath()}`));
  assert.ok(lines.some((l) => /^--work=.*work-main\.js$/.test(l)));
  assert.ok(lines.includes('--node-flag=--optimize-for-size'));
});

test('the upload and sf find the same accounts', { skip }, () => {
  const before = { home: process.env.SF_HOME_OVERRIDE, state: process.env.SF_STATE_DIR };
  const h = mkdtempSync(path.join(tmp, 'lookalikes-'));
  // Another program's folder with a similar name, an empty one and a backup are not accounts.
  for (const d of ['.claude', '.claude-work/projects', '.claude-mem/data', '.claude-old.bak/projects', '.codex-lab/sessions', '.codex-junk']) mkdirSync(path.join(h, d), { recursive: true });
  const found = (accounts: { agent: string; name: string }[]) => accounts.map((a) => `${a.agent}/${a.name}`).sort();
  Object.assign(process.env, { SF_HOME_OVERRIDE: h, SF_STATE_DIR: path.join(h, 'state-node') });
  try {
    const native = JSON.parse(execFileSync(BIN!, ['--probe', 'accounts'], { env: { ...process.env, SF_STATE_DIR: path.join(h, 'state-rust') }, encoding: 'utf8' }));
    assert.deepEqual(found(native), ['claude/default', 'claude/work', 'codex/lab']);
    assert.deepEqual(found(listAccounts()), found(native));
    // One taken off stays off for both, though its folder is still there, also when either writes the list again.
    removeAccount('claude', 'work');
    mkdirSync(path.join(h, '.claude-next', 'projects'), { recursive: true });
    const again = () => JSON.parse(execFileSync(BIN!, ['--probe', 'accounts'], { env: { ...process.env }, encoding: 'utf8' }));
    assert.deepEqual(found(again()), ['claude/default', 'claude/next', 'codex/lab']);
    assert.deepEqual(found(listAccounts()), found(again()));
  } finally {
    Object.assign(process.env, { SF_HOME_OVERRIDE: before.home, SF_STATE_DIR: before.state });
  }
});

test('sf uses only the native program it was written for', { skip }, () => {
  const cargo = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/native/Cargo.toml'), 'utf8');
  assert.equal(NATIVE_VERSION, /^version = "([^"]+)"/m.exec(cargo)![1], 'raise NATIVE_VERSION in daemon.ts with cli/native/Cargo.toml');
  assert.equal(execFileSync(BIN!, ['--version']).toString().trim(), NATIVE_VERSION);
});

test('the heartbeat alone updates last_seen, reads no transcripts and moves only the beat', { skip }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const st = path.join(tmp, 'state-beat');
    state(st, srv.url, 'beat-m');
    sessions();
    fake.tables.sf_machines.push({ id: 'beat-m', name: 'here', last_seen: '2026-01-01T00:00:00.000Z' });
    const before = 'since\t1\nsoon\t2\nlate\t3\nbeat\t4\nroot\t2\t/nowhere\n';
    writeFileSync(path.join(st, 'schedule'), before);
    await runBin([st], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home, SF_BEAT: '1' });
    // Where things are (once a day), signing in again (each run renews its token), then the one call.
    assert.deepEqual(fake.requests.map((r) => r.url.split('/').at(-1)), ['session-foundry.json', 'login_renew', 'beat']);
    assert.ok(Date.now() - Date.parse(fake.tables.sf_machines[0].last_seen) < 60_000);
    // The same load numbers load.ts sends.
    const m = fake.tables.sf_machines[0];
    assert.ok(m.cpus > 0 && m.load_at === m.last_seen, JSON.stringify(m));
    if (process.platform !== 'win32') assert.equal(typeof m.load1, 'number');
    if (process.platform === 'linux' || process.platform === 'darwin') assert.ok(m.mem_free_pct >= 0 && m.mem_free_pct <= 100);
    const after = readFileSync(path.join(st, 'schedule'), 'utf8');
    assert.equal(after.replace(/^beat.*\n/m, ''), before.replace(/^beat.*\n/m, ''));
    assert.ok(Number(after.match(/^beat\t(\d+)/m)![1]) > Date.now() + 240_000);
    assert.equal(fake.files.size, 0);
  } finally {
    srv.close();
  }
});

test('a run with nothing new uploads nothing (sync-state dates read back exactly)', { skip }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const st = path.join(tmp, 'state-again');
    state(st, srv.url, 'again');
    sessions();
    // Dates with sub-millisecond parts, which a fast float parser can read back one bit off.
    const { file, rollout } = sessions();
    for (const [f, t] of [[file, 1734282000123.4567], [rollout, 1765000000987.6543]] as const) utimesSync(f, t / 1000, t / 1000);
    await runBin([st], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home });
    const again = await runBin([st], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home });
    assert.doesNotMatch(again, /pushed/, again);
  } finally {
    srv.close();
  }
});

test('a Codex rename alone updates the title, and nothing else', { skip }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  const was = process.env.SF_STATE_DIR;
  try {
    const st = path.join(tmp, 'state-rename');
    state(st, srv.url, 'rename');
    sessions();
    await runBin([st], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home });
    const index = path.join(home, '.codex', 'session_index.jsonl');
    // The scheduled check starts the work when the title file changes.
    assert.ok(readFileSync(path.join(st, 'schedule'), 'utf8').split('\n').includes(`config\t${index}`));
    const api = new Api({ address: srv.url }, fetch);
    const codexTitle = async () => (await remoteSessions(api, 'reader')).find((e) => e.agent === 'codex')?.title;
    assert.notEqual(await codexTitle(), 'Renamed in Codex');
    const files = fake.files.size;

    appendFileSync(index, JSON.stringify({ id: '019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f', thread_name: 'Renamed in Codex', updated_at: '2026-12-16T10:00:00Z' }) + '\n');
    assert.match(await runBin([st], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home }), /pushed 0 lines from 1 sessions/);
    assert.equal(await codexTitle(), 'Renamed in Codex');
    assert.equal(fake.files.size, files, 'no transcript files uploaded for a rename');
    assert.doesNotMatch(await runBin([st], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home }), /pushed/);
  } finally {
    process.env.SF_STATE_DIR = was;
    srv.close();
  }
});

/** A home and a state folder of their own, with the sessions given: each a prompt and an answer in `cwd`. */
function own(name: string, url: string, transcripts: 'all' | 'off' = 'off') {
  const h = path.join(tmp, name);
  const st = path.join(h, 'state');
  const cwd = path.join(h, 'app');
  mkdirSync(cwd, { recursive: true });
  state(st, url, name, transcripts);
  const say = (id: string, text: string, n = 1) => {
    const dir = path.join(h, '.claude', 'projects', '-app');
    mkdirSync(dir, { recursive: true });
    const at = (s: number) => `2026-12-0${n}T09:00:0${s}.000Z`;
    const line = (type: string, uuid: string, parentUuid: string | null, content: unknown, s: number) => JSON.stringify({ type, uuid, parentUuid, sessionId: id, cwd, timestamp: at(s), message: { role: type, content } }) + '\n';
    appendFileSync(path.join(dir, `${id}.jsonl`), line('user', `u${n}`, n > 1 ? `a${n - 1}` : null, text, 0) + line('assistant', `a${n}`, `u${n}`, [{ type: 'text', text: 'Done.' }], 1));
    return path.join(dir, `${id}.jsonl`);
  };
  /** sf-check as another program starts it, not a person at a terminal. */
  const run = (args: string[], env: Record<string, string> = {}) =>
    new Promise<string>((ok) => {
      execFile(BIN!, [...args, st], { encoding: 'utf8', env: { PATH: process.env.PATH!, SF_CREDSTORE: 'file', SF_HOME_OVERRIDE: h, HOME: h, SHELL: '/bin/sh', ...env } }, (_, stdout) => ok(stdout));
    });
  return { h, st, cwd, say, run };
}
const ID = '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6';

test('an upload not started from a terminal has the login shell\'s secrets redacted, or does not run', { skip: skip || (process.platform === 'win32' && 'no login shell there') }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const o = own('no-terminal', srv.url);
    o.say(ID, `log in with ${shellSecret} and restart`);
    // As `ssh machine sf sync` or cron starts it.
    const none = JSON.parse(await o.run(['--push'], { SHELL: '/no/such/shell' }));
    assert.match(none.error, /login shell.*nothing was uploaded.*Run sf sync in a terminal/);
    assert.equal(fake.tables.sf_sessions.length, 0);
    assert.equal(JSON.parse(await o.run(['--push', '--dry-run'], { SHELL: '/no/such/shell' })).pending, 1, 'a dry run sends nothing, so it needs none');
    const sh = path.join(o.h, 'login-shell');
    writeFileSync(sh, `#!/bin/sh\nexport DEPLOY_PASSWORD=${shellSecret}\nexec /bin/sh -c "$2"\n`, { mode: 0o755 });
    assert.equal(JSON.parse(await o.run(['--push'], { SHELL: sh })).sessions, 1);
    assert.match(plain(fake.tables.sf_messages[0].body), /log in with \[REDACTED:env_value\] and restart/);
    assert.ok(!JSON.stringify(fake.requests).includes(shellSecret));
  } finally {
    srv.close();
  }
});

test('a session that can not go up is said once in the log, and names what to look at', { skip }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const o = own('said-once', srv.url);
    o.say(ID, 'hello');
    const env = path.join(o.cwd, '.env.local');
    unreadable(env);
    const first = await o.run(['--sync']);
    assert.match(first, /could not upload "5f0c8e7a": can't read the working folder's \.env files \(\.env\.local: /);
    assert.doesNotMatch(await o.run(['--sync'], {}), /could not upload/);
    assert.match(JSON.parse(readFileSync(path.join(o.st, 'daemon.json'), 'utf8')).state, /1 sessions could not be uploaded/);
    // An encrypted copy beside it, or one in Latin-1, is no reason to wait.
    rmSync(env);
    writeFileSync(`${env}.gpg`, Buffer.from([0x85, 0x01, 0xff, 0xfe, 0x00, 0x41]));
    writeFileSync(env, Buffer.from('# privé\nLOCAL_SETTING=hello-there\n', 'latin1'));
    assert.match(await o.run(['--sync']), /pushed 2 lines from 1 sessions/);
    unreadable(env);
    o.say(ID, 'again', 2);
    assert.match(await o.run(['--sync']), /could not upload/, 'said again once it was well in between');
  } finally {
    srv.close();
  }
});

test('a transcript named after a secret stays here', { skip }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const o = own('named', srv.url);
    o.say(ghToken, 'hello');
    o.say(ID, 'hello');
    const r = JSON.parse(await o.run(['--push']));
    assert.equal(r.sessions, 1);
    assert.match(r.failed[0].error, /file name looks like it contains a secret\. Rename the file, then run sf sync/);
    assert.ok(!JSON.stringify([r, fake.tables, fake.requests]).includes(ghToken));
  } finally {
    srv.close();
  }
});

test('a title cut in the middle of a password shows no part of it', { skip }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const o = own('cut', srv.url);
    const pw = 'Tr0ub4dor' + 'AndHorse'.repeat(3);
    const token = ghToken + 'x9'.repeat(458);
    o.say(ID, `use ${token} then run psql postgres://admin:${pw}@db/app and report`);
    await o.run(['--push']);
    const { title } = JSON.parse(plain(fake.tables.sf_sessions[0].meta));
    assert.equal(title, 'use [REDACTED:github_token] then run psql …');
    assert.ok(!JSON.stringify(fake.requests).includes(pw.slice(0, 6)));
  } finally {
    srv.close();
  }
});

test('a lock whose run is gone is taken over though its number belongs to another program by now', { skip }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const o = own('left', srv.url);
    o.say(ID, 'hello');
    const locks = ['work.lock', 'sync.lock'].map((n) => path.join(o.st, n));
    // This test's own number stands for the other program.
    for (const f of locks) writeFileSync(f, String(process.pid));
    assert.match(await o.run(['--sync']), new RegExp(`an earlier run \\(process ${process.pid}\\) is still at it`));
    assert.match(JSON.parse(await o.run(['--push'])).error, /Another sync is already running/);
    assert.equal(fake.tables.sf_sessions.length, 0);
    // A run dates its locks while it goes on; these were not for longer than one may stand still.
    const old = new Date(Date.now() - 11 * 60_000);
    for (const f of locks) utimesSync(f, old, old);
    assert.match(await o.run(['--sync']), /pushed 2 lines from 1 sessions/);
    for (const f of locks) assert.equal(existsSync(f), false);
  } finally {
    srv.close();
  }
});

test('a transcript its agent moved goes on where it was, and is not uploaded again from its start', { skip }, async () => {
  const fake = fakeSupabase();
  const server = await serve(fake);
  const { file } = sessions();
  const moved = path.join(home, '.claude', 'projects', '-home-dev-acme-app--claude-worktrees-next', path.basename(file));
  const dir = path.join(tmp, 'state-moved');
  const go = (env = {}) => runBin([dir], { SF_SERVICE: '1', SHELL: '/bin/sh', HOME: home, ...env });
  try {
    state(dir, server.url, 'm-1', 'off');
    await go();
    const row = () => fake.tables.sf_sessions.find((r: any) => r.agent === 'claude');
    const before = { lines: row().line_count, sent: fake.requests.length };
    mkdirSync(path.dirname(moved), { recursive: true });
    renameSync(file, moved);
    appendFileSync(moved, JSON.stringify({ type: 'user', uuid: 'moved', parentUuid: 'zz', message: { role: 'user', content: 'on from the worktree' }, timestamp: new Date().toISOString() }) + '\n');
    await go({ SF_PROGRESS: '1' });
    assert.ok(row().progress_at, 'how far it is, is told from the new path too');
    await go();
    assert.equal(row().line_count, before.lines + 1);
    const sent = fake.requests.slice(before.sent).filter((r) => r.url.endsWith('/store_write')).flatMap((r) => r.body.sessions);
    assert.deepEqual(sent.map((s: any) => [s.replace, s.messages.length]), [[undefined, 1]], 'only the new line');
    for (const f of ['sync-state.json', 'progress-state.json']) assert.ok(!readFileSync(path.join(dir, f), 'utf8').includes(JSON.stringify(file)), `${f} has it once`);
  } finally {
    rmSync(path.dirname(moved), { recursive: true, force: true });
    server.close();
  }
});

test('files a session no longer has are deleted, also when the run is killed around that', { skip }, async () => {
  const fake = fakeSupabase();
  let armed: 'saved' | 'delete' | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    if (armed === 'delete' && req.url!.endsWith('/files_rm')) return void child!.kill('SIGKILL');
    const r = await fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, body: raw.length ? (req.method === 'PUT' ? new Uint8Array(raw) : raw.toString()) : undefined } as any);
    // Saved, but the run never hears of it.
    if (armed === 'saved' && req.url!.endsWith('/store_write') && raw.includes('"chunks"')) return void child!.kill('SIGKILL');
    res.writeHead(r.status, { 'content-type': 'application/json' });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  try {
    const o = own('killed', `http://127.0.0.1:${(server.address() as any).port}`, 'all');
    o.say(ID, 'one');
    await o.run(['--push']);
    let n = 2;
    for (const at of ['delete', 'saved'] as const) {
      o.say(ID, 'more', n++);
      armed = at;
      child = spawn(BIN!, ['--push', o.st], { stdio: 'ignore', env: { PATH: process.env.PATH!, SF_CREDSTORE: 'file', SF_HOME_OVERRIDE: o.h, HOME: o.h, SHELL: '/bin/sh' } });
      await new Promise((ok) => child!.on('close', ok));
      assert.equal(child.signalCode, 'SIGKILL', at);
      armed = undefined;
      o.say(ID, 'and more', n++);
      assert.deepEqual(JSON.parse(await o.run(['--push'])).failed, []);
      const has = JSON.parse(plain(fake.tables.sf_sessions[0].chunks)) as string[];
      assert.deepEqual([...fake.files.keys()].map((f) => f.split('/').at(-1)).sort(), [...has].sort(), `killed at: ${at}`);
    }
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('accounts: a link to a folder that is one already is no second one, by the rule of accounts.ts', { skip: skip || (process.platform === 'win32' && 'links need a permission there') }, async () => {
  const fake = fakeSupabase();
  const srv = await serve(fake);
  try {
    const o = own('links', srv.url);
    for (const d of ['.claude-b/projects', '.codex/sessions', 'elsewhere/codex-lab/sessions']) mkdirSync(path.join(o.h, d), { recursive: true });
    symlinkSync(path.join(o.h, '.claude-b'), path.join(o.h, '.claude-a'));
    symlinkSync(path.join(o.h, '.codex'), path.join(o.h, '.codex-link'));
    symlinkSync(path.join(o.h, 'elsewhere', 'codex-lab'), path.join(o.h, '.codex-lab'));
    const all = () => JSON.parse(readFileSync(path.join(o.st, 'accounts.json'), 'utf8')).accounts.map((a: any) => `${a.agent}/${a.name} ${path.relative(o.h, a.dir)}`);
    const want = ['claude/a .claude-a', 'codex/default .codex', 'codex/lab .codex-lab'];
    await o.run(['--push']);
    assert.deepEqual(all(), want);
    await o.run(['--push']);
    assert.deepEqual(all(), want, 'the same from the saved list');
  } finally {
    srv.close();
  }
});
