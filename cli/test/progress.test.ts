import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// What is going on, from one chat: who needs you, who is at work and how far,
// an answer that reaches only what was shown, and each chat its own replies.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-progress-'));
Object.assign(process.env, { SF_STATE_DIR: path.join(tmp, 'state'), SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file' });

const { newContentKey, deriveKeys } = await import('../src/sync/crypto.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { Api } = await import('../src/sync/api.js');
const { nativeCheck } = await import('../src/sync/daemon.js');
const { activeSessions, atWorkHere, movedAt, progressLine, progressTime, stateNow } = await import('../src/sync/progress.js');
const { requestId, sealEvent } = await import('../src/remote/protocol.js');
const { ensureDeviceKey } = await import('../src/remote/device.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();

test('a session is at work from its transcript, or from a newer state', () => {
  assert.equal(movedAt({ progress_at: ago(1) }), ago(1), 'opened by hand, no hooks');
  assert.equal(movedAt({ state: 'idle', state_at: ago(5), progress_at: ago(1) }), ago(1), 'typed to since');
  assert.equal(movedAt({ state: 'idle', state_at: ago(1), progress_at: ago(5) }), undefined, 'stopped: its transcript just ends');
  assert.equal(movedAt({ state: 'running', state_at: ago(3) }), ago(3), 'started a moment ago');
  assert.equal(movedAt({ progress_at: ago(180) }), undefined, 'a terminal closed in the middle');
  assert.equal(movedAt({}), undefined);
});

test('a state nobody took back does not last', () => {
  assert.equal(stateNow({ state: 'running', state_at: ago(3) }), 'running');
  assert.equal(stateNow({ state: 'running', state_at: ago(20) }), 'idle', 'its machine sees no turn: it was killed');
  assert.equal(stateNow({ state: 'running', state_at: ago(20), progress_at: ago(25) }), 'running', 'a long command');
  assert.equal(stateNow({ state: 'running', state_at: ago(3000), progress_at: ago(3000) }), 'idle', 'its machine was turned off');
  assert.equal(stateNow({ state: 'waiting', state_at: ago(3000), progress_at: ago(1) }), 'waiting');
  assert.equal(stateNow({ state: 'waiting', state_at: ago(8 * 1440) }), 'idle');
  assert.deepEqual([stateNow({ state: 'error', state_at: ago(1) }), stateNow({})], ['error', undefined]);
});

test('progress in words: counted, never guessed', () => {
  const plan = [{ text: 'a', state: 'done' as const }, { text: 'write the tests', state: 'doing' as const }, { text: 'c', state: 'todo' as const }];
  assert.equal(progressLine({ plan }), '1 of 3 · now: write the tests');
  assert.equal(progressLine({ plan: plan.slice(0, 1), last: 'npm test' }), '1 of 1 · last: npm test');
  assert.equal(progressLine({ last: 'editing form.ts' }), 'no plan · last: editing form.ts');
  assert.equal(progressLine({}), 'no plan');
  assert.equal(progressTime({ since: ago(24), movedAt: ago(1) }, now), '24 min, moved 1 min ago');
  assert.equal(progressTime({ since: ago(101), movedAt: ago(15) }, now), '1 h 41 min, quiet for 15 min');
});

const native = nativeCheck();
test('plans and steps as the agents write them', { skip: !native && 'not built; npm run native' }, () => {
  const read = (agent: string, lines: object[]) =>
    spawnSync(native!, ['--probe', 'progress', agent], { input: lines.map((l, i) => JSON.stringify({ timestamp: `2026-12-01T10:00:0${i}Z`, ...l })).join('\n') + '\n', encoding: 'utf8' }).stdout.trim().split('\n').map((l) => JSON.parse(l));
  const call = (name: string, input: object) => ({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name, input }] } });
  const made = (id: string, subject: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }, toolUseResult: { task: { id, subject } } });
  const claude = read('claude', [
    { type: 'user', message: { role: 'user', content: 'go' } },
    call('TaskCreate', { subject: 'read' }), made('1', 'read'), made('2', 'write'),
    call('TaskUpdate', { taskId: '1', status: 'completed' }), call('TaskUpdate', { taskId: '2', status: 'in_progress', subject: 'write it' }),
    { ...call('Bash', { command: 'a subagent step' }), isSidechain: true },
    call('mcp__github__create_issue', {}),
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
  ]);
  assert.deepEqual(claude[5].shown.plan, [{ text: 'read', state: 'done' }, { text: 'write it', state: 'doing' }]);
  assert.deepEqual(claude[6], claude[5], "a subagent's steps are its own");
  assert.equal(claude[7].moved, '2026-12-01T10:00:07Z');
  assert.equal(claude[8].moved, null, 'interrupted: the turn is over');

  const reply = (text: string) => ({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
  // A command left running: between turns the session waits on it, if Claude Code says it is still at work.
  const bash = (id: string, description: string) => ({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'x', description } }] } });
  const answered = (id: string, toolUseResult: object) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, toolUseResult });
  const left = read('claude', [
    bash('t1', 'long build'), answered('t1', { backgroundTaskId: 'b1' }), bash('t2', 'look around'), answered('t2', { stdout: '' }),
    { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Building.' }] } },
    { type: 'queue-operation', operation: 'enqueue', content: '<task-notification>\n<tool-use-id>t1</tool-use-id>\n<status>completed</status>\n</task-notification>' },
  ]);
  assert.deepEqual([left[4].shown, left[4].open.last], [null, 'waiting for long build']);
  assert.equal(left[5].open.last, 'waiting for something it left running');
  // Two ends that nothing is said of: the agent stopped it itself, and a monitor's time was up.
  const stopped = read('claude', [bash('t1', 'long build'), answered('t1', { backgroundTaskId: 'b1' }), bash('t2', 'watch'), answered('t2', { taskId: 'm1', timeoutMs: 1000, persistent: false }), reply('Building.'), answered('t9', { task_id: 'b1', task_type: 'local_bash' })]);
  assert.deepEqual([stopped[4].open.last, stopped[5].open.last], ['waiting for long build', 'waiting for something it left running']);

  // A turn that ends in a question waits for its person; one that ends in anything else doesn't.
  const go = { type: 'user', message: { role: 'user', content: 'go' } };
  const asks = read('claude', [go, reply('Is it the limit? Yes, it was.\n\nFixed it.\n\nAll tests pass.\n\nPushed.'), go, reply('Tests pass.\n\n**Shall I push?**\n\nI will wait.'), go, bash('t3', 'push')]);
  assert.deepEqual(asks.map((x) => x.shown?.needs), [undefined, undefined, undefined, '**Shall I push?**', undefined, undefined]);
  assert.equal(asks[3].shown.moved, '2026-12-01T10:00:03Z', 'when it asked');

  const item = (payload: object) => ({ type: 'response_item', payload });
  const codex = read('codex', [
    { type: 'event_msg', payload: { type: 'task_started' } },
    item({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"npm test"}' }),
    item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Tests pass, now the plan.' }] }),
    item({ type: 'function_call', name: 'update_plan', arguments: '{"plan":[{"step":"x","status":"completed"},{"step":"y","status":"pending"}]}' }),
    { type: 'event_msg', payload: { type: 'turn_aborted' } },
  ]);
  assert.equal(codex[1].shown.last, 'npm test');
  assert.ok(codex[2].moved, 'a message in the middle does not end the turn');
  assert.deepEqual([codex[3].shown.plan.length, codex[3].shown.last], [2, 'npm test']);
  assert.equal(codex[4].moved, null);
  assert.equal(read('codex', [item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Which port?' }] })])[0].shown.needs, 'Which port?');
});

// ---- The commands, against a fake Supabase on loopback ----

const contentKey = newContentKey();
const keys = deriveKeys(contentKey);
const HERE = 'aaaaaaaa-0000-4000-8000-000000000001';
const MINI = 'bbbbbbbb-0000-4000-8000-000000000002';
const fake = fakeSupabase();
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const r = await fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, body: chunks.length ? Buffer.concat(chunks).toString() : undefined } as any);
  res.writeHead(r.status, { 'content-type': 'application/json' });
  res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
after(() => (server.closeAllConnections(), server.close()));
const url = `http://127.0.0.1:${(server.address() as any).port}`;
const signIn = (dir: string, machineId: string) => {
  process.env.SF_STATE_DIR = dir;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, 'provider.json'), JSON.stringify({ address: url, machineId, machineName: machineId === HERE ? 'laptop' : 'mini' }), { mode: 0o600 });
  setSecret('refresh-token', 'rt');
  setSecret('content-key', contentKey.toString('base64'));
};
fake.tables.sf_machines.push(
  { id: HERE, name: 'laptop', platform: 'test', last_seen: ago(0), revoked_at: null },
  { id: MINI, name: 'mini', platform: 'test', last_seen: ago(30), revoked_at: null },
);
// The other machine's own key, so what it says is trusted here.
signIn(path.join(tmp, 'mini'), MINI);
const mini = await ensureDeviceKey(new Api({ address: url }, fake.impl), keys, { machineId: MINI, machineName: 'mini' });
signIn(path.join(tmp, 'laptop'), HERE);

const p1 = (o: object) => 'p1.' + JSON.stringify(o);
const add = (id: string, title: string, more: object) => fake.tables.sf_sessions.push({ id: id.repeat(32), machine_id: MINI, host_machine: MINI, agent: 'claude', account: 'default', native_id: `n-${id}`, meta: p1({ title, cwd: '/app' }), updated_at: ago(1), ...more });
const say = (id: string, ev: any, at = now) => void fake.tables.sf_live.push({ seq: fake.tables.sf_live.length + 1, ...sealEvent(keys, mini, MINI, id.repeat(32), ev, at) });
const npm = { k: 'waiting' as const, request: 'r3', what: 'approval' as const, text: 'shell: npm publish' };
add('a', 'Fix login', { state: 'waiting', state_at: ago(2) });
say('a', npm, now - 120_000);
add('b', 'Search docs', { state: 'idle', state_at: ago(3) });
say('b', { k: 'text', text: 'tests pass' });
add('c', 'Team invites', { progress_at: ago(1), progress: p1({ since: ago(24), plan: [{ text: 'read', state: 'done' }, { text: 'write the tests', state: 'doing' }] }) });
add('d', 'Upgrade retry', { state: 'idle', state_at: ago(60), progress_at: ago(15), progress: p1({ since: ago(41), last: 'npm test' }) });

function sf(args: string[], env: Record<string, string> = {}): Promise<{ out: string; err: string; code: number }> {
  const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');
  const base: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  for (const k of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'SF_CHAT']) delete base[k];
  return new Promise((ok) => execFile(process.execPath, [cli, ...args], { env: { ...base, ...env }, encoding: 'utf8', cwd: tmp }, (e, out, err) => ok({ out, err, code: e ? Number((e as any).code) : 0 })));
}

test('active sessions: those of the last two hours, latest first', async () => {
  const list = await activeSessions(new Api({ address: url }, fake.impl));
  assert.deepEqual(list.map((a) => a.session[0]), ['c', 'd']);
});

test('sf inbox: who needs you with a request id, who is at work and how far, and when a machine is off', async () => {
  const [json, text, plain] = await Promise.all([sf(['inbox', '--json']), sf(['inbox']), sf([])]);
  assert.deepEqual([json, text, plain].map((r) => [r.code, r.err]), [[0, ''], [0, ''], [0, '']]);
  const { needs, active } = JSON.parse(json.out);
  assert.deepEqual(needs.map((n: any) => [n.title, n.state, n.online]), [['Fix login', 'waiting', false], ['Search docs', 'idle', false]]);
  assert.deepEqual(needs[0].waiting, { what: 'approval', text: 'shell: npm publish', request: requestId({ ...npm, at: ago(2) }) });
  assert.deepEqual(active.map((a: any) => [a.title, a.steps, a.now, a.last]), [['Team invites', { done: 1, total: 2 }, 'write the tests', undefined], ['Upgrade retry', undefined, undefined, 'npm test']]);
  assert.match(text.out, /NEEDS YOU\n.*Fix login +mini \(offline\) +wants to run: shell: npm publish\n.*Search docs.*finished 3m ago: tests pass\n\nACTIVE\n.*Team invites.*1 of 2 · now: write the tests +24 min, moved 1 min ago\n.*Upgrade retry.*no plan · last: npm test +41 min, quiet for 15 min/);
  assert.match(plain.out, /^NEEDS YOU\n[\s\S]*ACTIVE\n[\s\S]*\n\n[\s\S]*claude\/default/, 'the same lists above the sessions');
});

test('sf inbox --wait: at once for what this chat was not shown, else when the next session needs you or the time is up', async () => {
  const chat = { SF_CHAT: 'watcher' };
  const fresh = (r: { out: string }) => JSON.parse(r.out).needs.filter((n: any) => n.new).map((n: any) => n.title);
  assert.deepEqual(fresh(await sf(['inbox', '--json', '--wait', '5'], chat)), ['Fix login', 'Search docs'], 'its first look');
  const from = Date.now();
  assert.deepEqual(fresh(await sf(['inbox', '--json', '--wait', '0.03'], chat)), [], 'the time is up: the lists, with nothing new');
  assert.ok(Date.now() - from >= 1800, 'it waited');
  // One that comes while it waits (no Realtime here, so it looks every 10 seconds), and one between two calls.
  const waiting = sf(['inbox', '--json', '--wait', '5'], chat);
  await new Promise((r) => setTimeout(r, 2000));
  add('f', 'Came while waiting', { state: 'waiting', state_at: new Date().toISOString() });
  try {
    assert.deepEqual(fresh(await waiting), ['Came while waiting']);
    fake.tables.sf_sessions.at(-1)!.state_at = new Date(Date.now() + 1).toISOString();
    assert.deepEqual(fresh(await sf(['inbox', '--json', '--wait', '5'], chat)), ['Came while waiting']);
    assert.equal(fresh(await sf(['inbox', '--json'], { SF_CHAT: 'another' })).length, 3, 'each chat has its own');
  } finally {
    fake.tables.sf_sessions.pop();
  }
  assert.match((await sf(['inbox', '--follow', '--wait', '5'])).err, /Give one of them/);
});

test('a session that waits on a long command is not idle: here, and by its last word from elsewhere', async () => {
  const file = path.join(tmp, 'long.jsonl');
  const save = (s: object) => writeFileSync(path.join(process.env.SF_STATE_DIR!, 'progress-state.json'), JSON.stringify({ sessions: { [file]: s } }));
  save({ active: true, open: false, sentMoved: ago(40) });
  assert.deepEqual([atWorkHere().has(file), atWorkHere({ open: true }).has(file)], [true, false]);
  save({ active: false, open: true, sentMoved: ago(40) });
  assert.deepEqual([atWorkHere().has(file), atWorkHere({ open: true }).has(file)], [true, true]);
  save({ active: true, open: false, sentMoved: ago(180) });
  assert.equal(atWorkHere().has(file), false, 'nobody confirmed it for long');
  save({ active: false, open: false, sentMoved: null });
  assert.equal(atWorkHere().has(file), false);

  // Confirmed 20 minutes ago by its machine, and quiet for three hours before that.
  add('e', 'Train it', { state: 'idle', state_at: ago(300), progress_at: ago(20), progress: p1({ since: ago(200), moved: ago(190), last: 'waiting for the training run' }) });
  try {
    const [e] = (await activeSessions(new Api({ address: url }, fake.impl))).filter((a) => a.last?.includes('training'));
    assert.equal(e.movedAt, ago(190));
    assert.match(progressTime(e, now), /quiet for 3 h 10 min/);
  } finally {
    fake.tables.sf_sessions.pop();
  }
});

test('sf status: the whole plan, without asking the session', async () => {
  const id = JSON.parse((await sf(['inbox', '--json'])).out).active[0].id;
  const [text, json] = await Promise.all([sf(['status', id]), sf(['status', id, '--json'])]);
  assert.match(text.out, /: running[\s\S]*1 of 2 · now: write the tests[\s\S]*✓ read\n  ▸ write the tests/);
  const st = JSON.parse(json.out);
  assert.deepEqual([st.state, st.progress.steps, st.online], ['running', { done: 1, total: 2 }, false]);
  assert.equal(fake.tables.sf_commands.length, 0);
});

test('approve and deny reach only the request that was shown', async () => {
  const { needs } = JSON.parse((await sf(['inbox', '--json'])).out);
  const { id, waiting } = needs[0];
  for (const bare of await Promise.all([
    sf(['approve', id, '--json']),
    sf(['approve', id], { CLAUDE_CODE_SESSION_ID: 'chat-1' }),
    sf(['deny', id], { SF_CHAT: '', CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '' }),
  ])) assert.match(bare.err, /Say which request, with --request/);
  // Codex counts its requests again after a restart: the same r3, another command.
  say('a', { k: 'answered', request: 'r3', text: 'denied' });
  say('a', { ...npm, text: 'shell: rm -rf build' }, now + 1000);
  const late = await sf(['approve', id, '--json', '--request', waiting.request]);
  assert.equal(late.code, 1);
  const next = JSON.parse((await sf(['status', id, '--json'])).out).waiting.request;
  assert.match(late.err, new RegExp(`Nothing was allowed.*rm -rf build \\(request ${next}\\)`));
  assert.equal(fake.tables.sf_commands.length, 0, 'nothing went out');
  const ok = await sf(['approve', id, '--json', '--request', next], { SF_CHAT: 'chat-1' });
  assert.equal(JSON.parse(ok.out).state, 'sent');
  assert.equal(fake.tables.sf_commands.length, 1);
});

test('each chat has its own replies', async () => {
  const id = JSON.parse((await sf(['inbox', '--json'])).out).needs.find((n: any) => n.title === 'Search docs').id;
  await sf(['send', id, 'hi', '--json'], { CLAUDE_CODE_SESSION_ID: 'chat-2' });
  const kinds = async (env: Record<string, string>) => JSON.parse((await sf(['replies', '--json'], env)).out).map((r: any) => r.kind);
  assert.deepEqual(await Promise.all([kinds({ SF_CHAT: 'chat-1' }), kinds({ SF_CHAT: 'chat-2' }), kinds({})]), [['answer'], ['send'], []]);
});
