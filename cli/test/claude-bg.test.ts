import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { unreadable } from './unreadable.js';

// Claude sessions sf starts as Claude Code background sessions (claude-bg.ts):
// they run on their own and reach sf only through their hooks.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-claude-bg-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
// Run by an agent or a person, these send as a person (chatId).
for (const v of ['SF_CHAT', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete process.env[v];
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
process.env.FAKE_AGENT_LOG = path.join(tmp, 'agent.log');
process.env.FAKE_BG_STATE = path.join(tmp, 'bg.json');
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;
delete process.env.SF_OWNED;

const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { cloudId, shortRequest } = await import('../src/util.js');
const { keyTag, nameTag } = await import('../src/remote/device.js');
const { RemoteService } = await import('../src/remote/service.js');
const { RemoteClient } = await import('../src/remote/client.js');
const { savePolicy } = await import('../src/remote/policy.js');
const { runHook } = await import('../src/remote/hook.js');
const { hookScript, nativeHooks } = await import('../src/hooks.js');
const { spawnSync } = await import('node:child_process');
const { bgSettings, bgStart, bgSupported, startPrompt, whereIs } = await import('../src/remote/claude-bg.js');
const T = await import('../src/remote/terminal.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const FAKE = path.join(FIX, 'fake-claude-bg.mjs');
/** Claude's background sessions; on Windows sf hosts Claude itself (bgSupported), as remote.test.ts checks. */
const noBg = process.platform === 'win32' && 'sf does not use claude --bg on Windows';
const NATIVE = '7a1b2c3d-0000-4000-8000-00000000abcd';
const KEY = T.terminalKey('claude', NATIVE);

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
const outbox = () => T.takeOutbox().map(({ file, out }) => (rmSync(file), out));
const reset = () => {
  for (const d of ['terminals', 'inbox', 'outbox', 'answers']) rmSync(path.join(process.env.SF_STATE_DIR!, d), { recursive: true, force: true });
};
const owned = <R>(fn: () => Promise<R>) => async () => {
  process.env.SF_OWNED = '1';
  try {
    return await fn();
  } finally {
    delete process.env.SF_OWNED;
  }
};

test('settings for a background session: sf’s hooks with SF_OWNED, and only what sf remote on lacks', { skip: noBg }, () => {
  const dir = path.join(tmp, 'acct');
  mkdirSync(dir, { recursive: true });
  const all = JSON.parse(bgSettings(dir));
  assert.deepEqual(all.env, { SF_OWNED: '1', CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' });
  for (const e of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd', 'PermissionRequest', 'Notification']) assert.ok(all.hooks[e], e);
  assert.deepEqual(all.hooks.PermissionRequest[0].hooks[0].args.slice(1, 3), ['claude', 'perm']);
  writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node', args: ['/x/hook-main.js', 'claude', 'stop', '/another/state'] }] }] } }));
  assert.equal(Object.keys(JSON.parse(bgSettings(dir)).hooks).length, 8, 'hooks for another state folder: all of them');
  writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node', args: ['/x/hook-main.js', 'claude', 'stop', process.env.SF_STATE_DIR] }] }] } }));
  assert.deepEqual(Object.keys(JSON.parse(bgSettings(dir)).hooks), ['PermissionRequest', 'Notification']);
  assert.equal(bgSupported(FAKE), true);
  assert.equal(bgSupported(path.join(tmp, 'no-such-claude')), false);
});

test('hooks of a session sf started: first message by its token, every turn reported, approvals held until answered', owned(async () => {
  reset();
  // Remote control on, terminal messages off: starting it was the consent.
  savePolicy({ enabled: true, terminals: false });
  T.leaveStart('0123456789abcdef', { machine: B, account: 'default', message: { agent: 'claude', account: 'default', from: 'laptop', by: 'user', text: 'fix the build', at: new Date().toISOString() } });
  await runHook('claude', 'start', { session_id: NATIVE });
  const r = await runHook('claude', 'prompt', { session_id: NATIVE, prompt: startPrompt('0123456789abcdef', 'user') });
  assert.match(JSON.parse(r.stdout!).hookSpecificOutput.additionalContext, /fix the build/);
  const session = cloudId(B, 'claude', 'default', NATIVE);
  assert.equal(T.readOwner(KEY)?.session, session, 'the cloud id, worked out from the id Claude gave it');
  assert.deepEqual(outbox(), [{ session, events: [{ k: 'user', text: 'fix the build' }] }]);
  await runHook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'fixed' });
  // A turn nobody sent a message for (someone typed after claude attach) still reports.
  await runHook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'and again' });
  assert.deepEqual(outbox().map((o) => o.events), [[{ k: 'text', text: 'fixed' }, { k: 'done' }], [{ k: 'text', text: 'and again' }, { k: 'done' }]]);

  // An approval: shown as waiting, held until the answer file comes.
  const held = runHook('claude', 'perm', { session_id: NATIVE, tool_name: 'Bash', tool_input: { command: 'npm publish', description: 'Release it' }, permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm publish *' }, { toolName: 'WebSearch' }], behavior: 'allow', destination: 'localSettings' }, { type: 'setMode', mode: 'acceptEdits', destination: 'session' }] }, { pollMs: 5, parentAlive: () => true });
  let waiting: any;
  for (let i = 0; i < 200 && !waiting; i++) {
    waiting = outbox().flatMap((o) => o.events).find((e) => e.k === 'waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
  // The whole input, for the service to redact and then put on lines.
  assert.equal(shortRequest(waiting.text), 'Bash: npm publish\n  --always allows: Bash(npm publish *)\n  --always allows: WebSearch\n  description: Release it');
  assert.equal(T.awaitsAnswer(KEY, waiting.request), true);
  T.writeAnswer(KEY, waiting.request, { decision: 'always' });
  const out = JSON.parse((await held).stdout!);
  assert.deepEqual(out.hookSpecificOutput, { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedPermissions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm publish *' }, { toolName: 'WebSearch' }], behavior: 'allow', destination: 'session' }] } });
  assert.equal(T.awaitsAnswer(KEY, waiting.request), false);
  assert.deepEqual(outbox().flatMap((o) => o.events), [{ k: 'answered', request: waiting.request, text: 'allowed for this session' }]);

  // Parallel tool calls: each approval waits until the one before it is answered, so no answer is lost.
  const both = ['one', 'two'].map((command) => runHook('claude', 'perm', { session_id: NATIVE, tool_name: 'Bash', tool_input: { command } }, { pollMs: 5, parentAlive: () => true }));
  const texts: string[] = [];
  for (let n = 0; n < 2; n++) {
    await new Promise((r) => setTimeout(r, 100));
    const asked = outbox().flatMap((o) => o.events).filter((e) => e.k === 'waiting');
    assert.equal(asked.length, 1, 'one at a time');
    texts.push(asked[0].text);
    T.writeAnswer(KEY, (asked[0] as any).request, { decision: 'allow' });
  }
  for (const h of both) assert.match((await h).stdout!, /"allow"/);
  assert.deepEqual(texts.sort(), ['Bash: one', 'Bash: two']);
  assert.deepEqual(readdirSync(path.join(process.env.SF_STATE_DIR!, 'answers')), []);
  outbox();

  // An answer this sf does not know (the daemon refuses those first): no decision, so Claude Code asks in the session.
  const odd = runHook('claude', 'perm', { session_id: NATIVE, tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }, { pollMs: 5, parentAlive: () => true });
  let asked: any;
  for (let i = 0; i < 200 && !asked; i++) {
    asked = outbox().flatMap((o) => o.events).find((e) => e.k === 'waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
  T.writeAnswer(KEY, asked.request, { decision: 'later' as 'allow' });
  assert.deepEqual(await odd, { code: 0 });
  assert.deepEqual(outbox().flatMap((o) => o.events), [{ k: 'answered', request: asked.request, text: 'left to the session: this sf does not know that answer (sf upgrade, there)' }]);
  assert.deepEqual(readdirSync(path.join(process.env.SF_STATE_DIR!, 'answers')), []);

  // A question: its answer goes back as Claude Code's own screen would give it.
  const tool_input = { questions: [{ question: 'Which colour?', options: [{ label: 'Green' }, { label: 'Blue' }] }] };
  const asks = runHook('claude', 'perm', { session_id: NATIVE, tool_name: 'AskUserQuestion', tool_input }, { pollMs: 5, parentAlive: () => true });
  let q: any;
  for (let i = 0; i < 200 && !q; i++) {
    q = outbox().flatMap((o) => o.events).find((e) => e.k === 'waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.deepEqual([q.what, q.text], ['question', 'Which colour? (Green / Blue)']);
  assert.equal(T.shownQuestion(KEY)!.request, q.request);
  T.writeAnswer(KEY, q.request, { decision: 'allow', message: 'Green' });
  assert.deepEqual(JSON.parse((await asks).stdout!).hookSpecificOutput.decision, { behavior: 'allow', updatedInput: { ...tool_input, answers: { 'Which colour?': 'Green' } } });
  assert.deepEqual(outbox().flatMap((o) => o.events), [{ k: 'answered', request: q.request, text: 'answered: Green' }]);
  assert.equal(T.shownQuestion(KEY), undefined);

  // The session went away: nothing said, so Claude Code asks in its own way.
  assert.deepEqual(await runHook('claude', 'perm', { session_id: NATIVE, tool_name: 'Bash', tool_input: {} }, { pollMs: 5, parentAlive: () => false }), { code: 0 });
}));

/** The hooks the way a background session runs them: Node, or the native --hook first (Node only when there is something to say). */
const nativeHook = async (agent: string, event: string, input: unknown) => {
  const r = spawnSync(nativeHooks()!, ['--hook', process.env.SF_STATE_DIR!, process.execPath, hookScript(), agent, event], { input: JSON.stringify(input), encoding: 'utf8', env: process.env });
  return { code: r.status ?? 0, ...(r.stdout ? { stdout: r.stdout } : {}), ...(r.stderr ? { stderr: r.stderr } : {}) };
};
for (const [name, hook] of [['Node', runHook], ['native', nativeHook]] as const) {
  test(`${name} hooks of a session the person started and sf resumed: its message by the token, and every turn counts as use`, { skip: name === 'native' && !nativeHooks() && 'not built; npm run native' }, async () => {
    reset();
    savePolicy({ enabled: true, terminals: true });
    T.writeOwner(KEY, { session: 's1' });
    const message = { agent: 'claude' as const, account: 'default', session: 's1', nativeId: NATIVE, from: 'laptop', by: 'user' as const, text: 'resumed with this', at: '' };
    T.leaveStart('beefbeefbeefbeef', { machine: B, account: 'default', message });
    const prompt = startPrompt('beefbeefbeefbeef', 'user');
    assert.ok(!(await hook('claude', 'prompt', { session_id: 'another-session', prompt })).stdout, 'not for a copy');
    assert.match((await hook('claude', 'prompt', { session_id: NATIVE, prompt })).stdout!, /resumed with this/);
    outbox();
    for (const event of ['start', 'prompt', 'tool'] as const) {
      utimesSync(T.ownerFile(KEY), 1, 1);
      await hook('claude', event, { session_id: NATIVE });
      assert.ok(Date.now() - T.readOwner(KEY)!.at < 60_000, event);
    }
    await hook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'later', session_crons: [{ id: 'c1' }] });
    assert.equal(T.readPresence(KEY)?.waits, true, 'a scheduled prompt will wake it, so it stays open');
  });
  test(`${name} hooks of a session sf started, with terminal messages off: first message, turns, and what only the session can answer`, { skip: name === 'native' && !nativeHooks() && 'not built; npm run native' }, owned(async () => {
    reset();
    savePolicy({ enabled: true, terminals: false });
    T.leaveStart('feedfacefeedface', { machine: B, account: 'default', message: { agent: 'claude', account: 'default', from: 'laptop', by: 'user', text: 'hi there', at: new Date().toISOString() } });
    assert.deepEqual(await hook('claude', 'start', { session_id: NATIVE }), { code: 0 });
    assert.equal(T.readPresence(KEY)?.state, 'idle');
    const r = await hook('claude', 'prompt', { session_id: NATIVE, prompt: startPrompt('feedfacefeedface', 'user') });
    assert.match(JSON.parse(r.stdout!).hookSpecificOutput.additionalContext, /hi there/);
    const session = cloudId(B, 'claude', 'default', NATIVE);
    assert.deepEqual(outbox(), [{ session, events: [{ k: 'user', text: 'hi there' }] }]);
    await hook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'hello' });
    await hook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'typed after attach' });
    assert.deepEqual(outbox().map((o) => o.events.map((e: any) => e.text ?? e.k)), [['hello', 'done'], ['typed after attach', 'done']]);
    await hook('claude', 'notify', { session_id: NATIVE, notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    assert.deepEqual(outbox(), [], 'a finished turn: stop said it');
    await hook('claude', 'notify', { session_id: NATIVE, notification_type: 'elicitation_dialog', message: 'Pick a database' });
    const [q] = outbox().flatMap((o) => o.events) as any[];
    assert.equal(q.what, 'question');
    assert.match(q.text, /^Pick a database; answer it in the session itself \(claude attach there, or sf attach/);
    assert.equal(T.readPresence(KEY)?.state, 'idle', 'a notification is not a step');
    // Opened again after a long quiet time (claude attach): it counts as used now, or sf would stop it at once.
    for (const event of ['start', 'prompt', 'tool'] as const) {
      utimesSync(T.ownerFile(KEY), 1, 1);
      await hook('claude', event, { session_id: NATIVE });
      assert.ok(Date.now() - T.readOwner(KEY)!.at < 60_000, event);
    }
  }));
}

test('hooks: without SF_OWNED, a session gets no approvals held and needs sf remote on', async () => {
  reset();
  savePolicy({ enabled: true, terminals: false });
  T.writeOwner(KEY, { session: 's1' });
  assert.deepEqual(await runHook('claude', 'perm', { session_id: NATIVE, tool_name: 'Bash', tool_input: {} }, { pollMs: 5, parentAlive: () => true }), { code: 0 });
  await runHook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'x' });
  assert.deepEqual(outbox(), []);
});

test('daemon: a session Claude could not resume in the background does not count as sf\'s own', async () => {
  reset();
  const home = process.env.SF_HOME_OVERRIDE!;
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  const transcript = path.join(tmp, `${NATIVE}.jsonl`);
  writeFileSync(transcript, '');
  utimesSync(transcript, 1, 1);
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const client = await new RemoteClient({ api: sb().api, sb: sb(), keys, cfg: { url: '', anonKey: '', machineId: A } }).init();
  const session = cloudId(B, 'claude', 'default', NATIVE);
  const entry: any = { id: 'k3f9', agent: 'claude', account: 'default', nativeId: NATIVE, cwd: home, path: transcript, updatedAt: '' };
  savePolicy({ enabled: true });
  const svc = new RemoteService(sb(), keys, dkB, B, { binaries: { claude: '/bin/false' }, claudeBg: true, sessions: () => [entry] });
  const sent = await client.send({ ...entry, path: `remote:${session}`, remoteId: session, machineId: B, machine: 'mini' }, (ref) => ({ kind: 'send', text: 'hi', ...ref }));
  await svc.tick();
  const r = await client.result(sent.row.id);
  assert.equal(r?.status, 'failed', r?.message);
  assert.equal(T.readOwner(KEY), undefined);
});

test('sf remote off stops the background sessions sf started, and only those', { skip: noBg }, async () => {
  const { remoteOff } = await import('../src/remote/switch.js');
  reset();
  const bin = path.join(tmp, 'bin');
  mkdirSync(bin, { recursive: true });
  symlinkSync(FAKE, path.join(bin, 'claude'));
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  try {
    // No process of its own to end: the fake only marks it stopped.
    const pid = spawnSync(process.execPath, ['-e', '']).pid;
    writeFileSync(process.env.FAKE_BG_STATE!, JSON.stringify([{ id: 'aaaaaaaa', sessionId: NATIVE, pid }, { id: 'bbbbbbbb', sessionId: 'mine', pid }]));
    T.writeOwner(KEY, { session: 's1', dir: tmp });
    assert.doesNotMatch(await remoteOff(), /could not stop/);
    const now = JSON.parse(readFileSync(process.env.FAKE_BG_STATE!, 'utf8'));
    assert.deepEqual(now.map((s: any) => s.pid), [null, pid]);
    assert.deepEqual(outbox(), [{ session: 's1', events: [{ k: 'ended', text: 'stopped' }] }], 'its watchers hear it');
    process.env.FAKE_BG_INVALID = 'nothing readable';
    assert.match(await remoteOff(), /could not stop .*claude agents lists them/s);
  } finally {
    delete process.env.FAKE_BG_INVALID;
    process.env.PATH = PATH;
    savePolicy({ enabled: true });
  }
});

test('daemon: a quiet background session is stopped, but not one a person opened again, there or in a terminal', { skip: noBg }, async () => {
  reset();
  savePolicy({ enabled: true });
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fakeSupabase().impl);
  const svc = new RemoteService(sb, keys, dkB, B, { binaries: { claude: FAKE }, claudeBg: true, sessions: () => [] });
  // No process of its own to end: the fake only marks it stopped.
  const listed = (pid: number | null, status = 'idle') => writeFileSync(process.env.FAKE_BG_STATE!, JSON.stringify([{ id: NATIVE.slice(0, 8), sessionId: NATIVE, status, pid }]));
  const pid = () => JSON.parse(readFileSync(process.env.FAKE_BG_STATE!, 'utf8'))[0].pid;
  const gone = spawnSync(process.execPath, ['-e', '']).pid;
  const quiet = () => (T.writeOwner(KEY, { session: 's1', dir: tmp }), utimesSync(T.ownerFile(KEY), 1, 1));

  // claude attach wakes it: its start hook runs.
  listed(gone);
  quiet();
  await owned(() => runHook('claude', 'start', { session_id: NATIVE }))();
  await svc.tick();
  assert.equal(pid(), gone, 'just opened: left alone');

  // claude --resume in a terminal: open, but not in the background, so not sf's to stop or call stopped.
  listed(null);
  quiet();
  await svc.tick();
  assert.equal(T.readPresence(KEY)?.state, 'idle', 'still open there');
  await assert.rejects(svc.run({ kind: 'stop', session: 's1', agent: 'claude', account: 'default', nativeId: NATIVE } as any, 'laptop'), /open in a terminal: stop it there/);

  // It left a build running, or scheduled its next prompt: stopping it would end that.
  listed(gone);
  for (const left of [{ background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'long build' }] }, { session_crons: [{ id: 'c1' }] }]) {
    await owned(() => runHook('claude', 'stop', { session_id: NATIVE, ...left }))();
    const hourAgo = Date.now() / 1000 - 3600;
    utimesSync(T.ownerFile(KEY), hourAgo, hourAgo);
    await svc.tick();
    assert.equal(pid(), gone, 'still at work: left alone');
  }

  // After a day it is closed. Claude calls it busy for as long as what it left runs.
  listed(gone, 'busy');
  const longAgo = Date.now() / 1000 - 25 * 3600;
  utimesSync(T.ownerFile(KEY), longAgo, longAgo);
  await svc.tick();
  assert.equal(pid(), null, 'a day is enough');

  listed(gone);
  await owned(() => runHook('claude', 'stop', { session_id: NATIVE, background_tasks: [], session_crons: [] }))();

  // Claude can know about the new turn before its hook has reported it.
  for (const status of ['busy', 'waiting']) {
    listed(gone, status);
    quiet();
    await svc.tick();
    assert.equal(pid(), gone, 'the idle timer must not interrupt a new turn');
  }
  listed(gone);
  quiet();
  const screens = (svc as any).screens as Map<unknown, string>;
  screens.set({}, 's1');
  await svc.tick();
  assert.equal(pid(), gone, 'its screen is open somewhere');
  screens.clear();
  await svc.tick();
  assert.equal(pid(), null, 'quiet for long: stopped');
  assert.equal(T.readPresence(KEY), undefined);

  // At the limit, the quietest makes way for a new session, however short its quiet; one in a turn doesn't.
  savePolicy({ maxSessions: 1 });
  try {
    listed(gone);
    T.writeOwner(KEY, { session: 's1', dir: tmp });
    T.writePresence(KEY, { state: 'working' });
    await assert.rejects((svc as any).makeRoom(tmp), /already runs 1 sessions/);
    assert.equal(pid(), gone);
    T.writePresence(KEY, { state: 'idle' });
    T.writeOwner(KEY, { session: 's1', dir: tmp, start: 'abc' });
    T.leaveStart('abc', { machine: 'm1', account: 'default', message: {} } as any);
    await assert.rejects((svc as any).makeRoom(tmp), /already runs 1 sessions/, 'started a moment ago, its first message unread');
    rmSync(path.join(process.env.SF_STATE_DIR!, 'inbox', 'start-abc'));
    await (svc as any).makeRoom(tmp);
    assert.equal(pid(), null);
  } finally {
    savePolicy({ maxSessions: 4 });
  }
});

/** A background session the person started: sf's hooks from the account's settings, without SF_OWNED. */
function personal(hooks = true) {
  const { PermissionRequest, Notification, ...all } = JSON.parse(bgSettings(path.join(tmp, 'none'))).hooks;
  const r = spawnSync(process.execPath, [FAKE, '--bg', '--settings', JSON.stringify(hooks ? { hooks: all } : {}), 'first'], { encoding: 'utf8', cwd: tmp });
  assert.equal(r.status, 0, r.stderr);
}
const bgNow = (): any[] => (existsSync(process.env.FAKE_BG_STATE!) ? JSON.parse(readFileSync(process.env.FAKE_BG_STATE!, 'utf8')) : []);
const until = async (what: string, ok: () => unknown, step?: () => Promise<unknown>) => {
  for (let i = 0; i < 500; i++) {
    if (ok()) return;
    await step?.();
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`never: ${what}`);
};
const endAll = () => {
  for (const s of bgNow()) if (s.pid) try { process.kill(-s.pid, 'SIGTERM'); } catch { /* gone */ }
  rmSync(process.env.FAKE_BG_STATE!, { force: true });
};

test('a finished background entry cannot hide a live terminal or another running entry', { skip: noBg }, async () => {
  const old = { id: 'aaaaaaaa', sessionId: NATIVE, pid: null };
  const active = { sessionId: NATIVE, pid: process.pid, status: 'busy' };
  try {
    for (const id of [undefined, 'bbbbbbbb']) {
      writeFileSync(process.env.FAKE_BG_STATE!, JSON.stringify([old, { ...active, id }]));
      const { bg, open } = await whereIs(tmp, NATIVE, FAKE);
      assert.equal((id ? bg : open)?.pid, process.pid);
      await assert.rejects(bgStart({ dir: tmp, cwd: tmp, resume: NATIVE, binary: FAKE }), /already running/);
    }
  } finally {
    rmSync(process.env.FAKE_BG_STATE!, { force: true });
  }
});

test('an unreadable session list prevents a launch and keeps Claude output private', { skip: noBg }, async () => {
  try {
    for (const bad of ['private example output', '{"sessions":[]}']) {
      process.env.FAKE_BG_INVALID = bad;
      await assert.rejects(bgStart({ dir: tmp, cwd: tmp, resume: NATIVE, binary: FAKE }), {
        message: 'Could not read the session list. Check claude agents --json --all on that machine.',
      });
    }
  } finally {
    delete process.env.FAKE_BG_INVALID;
  }
});

test('a concurrent start with the same name cannot take the new session’s identity', { skip: noBg }, async () => {
  reset();
  endAll();
  process.env.FAKE_BG_TWIN = '1';
  try {
    const started = await bgStart({ dir: tmp, cwd: tmp, name: 'two alike', binary: FAKE });
    assert.equal(started.sessionId, bgNow()[0].sessionId);
  } finally {
    delete process.env.FAKE_BG_TWIN;
    endAll();
  }
});

test('a running background session without hooks is left alone even while idle', { skip: noBg }, async () => {
  reset();
  endAll();
  mkdirSync(path.join(process.env.SF_HOME_OVERRIDE!, '.claude'), { recursive: true });
  savePolicy({ enabled: true, terminals: true });
  personal(false);
  const entry: any = { agent: 'claude', account: 'default', nativeId: bgNow()[0].sessionId, cwd: tmp };
  const session = cloudId(B, 'claude', 'default', entry.nativeId);
  const svc = new RemoteService(new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fakeSupabase().impl), keys, dkB, B,
    { binaries: { claude: FAKE }, claudeBg: true, sessions: () => [entry] });
  try {
    await until('idle', () => bgNow()[0]?.status === 'idle');
    const pid = bgNow()[0].pid;
    await assert.rejects(svc.run({ ...entry, kind: 'send', session, text: 'one' }, 'laptop'), /without sf's hooks/);
    assert.equal(bgNow()[0].pid, pid);
    assert.equal(T.readOwner(T.terminalKey('claude', entry.nativeId)), undefined);
  } finally {
    endAll();
    svc.closeAll();
  }
});

test('daemon: a message reaches a background session the person started, and never starts a copy of it', { skip: noBg }, async () => {
  reset();
  endAll();
  mkdirSync(path.join(process.env.SF_HOME_OVERRIDE!, '.claude'), { recursive: true });
  savePolicy({ enabled: true, terminals: true });
  personal();
  const idle = () => bgNow()[0]?.status === 'idle';
  await until('its first turn ends', idle);
  const { sessionId: nativeId, pid } = bgNow()[0];
  const key = T.terminalKey('claude', nativeId);
  const transcript = path.join(tmp, `${nativeId}.jsonl`);
  writeFileSync(transcript, ''); // just written, as after a turn or claude stop
  const session = cloudId(B, 'claude', 'default', nativeId);
  const entry: any = { id: 'k3f9', agent: 'claude', account: 'default', nativeId, cwd: tmp, path: transcript, updatedAt: '' };
  const events: any[] = [];
  const logs: string[] = [];
  const svc = new RemoteService(new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fakeSupabase().impl), keys, dkB, B, { log: (s) => logs.push(s), binaries: { claude: FAKE }, claudeBg: true, sessions: () => [entry] });
  const send = (text: string) => svc.run({ kind: 'send', session, agent: 'claude', account: 'default', nativeId, text } as any, 'laptop');
  // What its hooks report, read before the service would pass it on.
  const heard = (text: string) => until(text, () => (events.push(...outbox().flatMap((o) => o.events)), events.some((e) => e.k === 'text' && e.text === `echo: ${text}`)));
  const stale = () => utimesSync(path.join(T.terminalsDir(), key), 1, 1);
  try {
    // Its waiting hook runs, although nobody attends it: woken like one in a terminal.
    const waiter = path.join(T.terminalsDir(), `${key}.waiter`);
    await until('its waiting hook', () => existsSync(waiter));
    const previous = readFileSync(waiter, 'utf8');
    assert.match(await send('one'), /^delivered: /);
    await heard('one');
    await until('idle again', idle);
    assert.equal(bgNow()[0].pid, pid);

    // Without that hook, it looks closed: stopped, then resumed, still one session.
    // The start and each turn's end launch a waiting hook of their own, which can come up after the turn reports idle:
    // on a busy machine the first turn's comes this late too, so take them away until none has come for a while.
    await until('the next waiting hook', () => existsSync(waiter) && readFileSync(waiter, 'utf8') !== previous);
    do {
      rmSync(waiter);
      await new Promise((r) => setTimeout(r, 1200));
    } while (existsSync(waiter));
    // The waiter's heartbeat is overdue, but the session itself still looks open.
    utimesSync(path.join(T.terminalsDir(), key), Date.now() / 1000 - 100, Date.now() / 1000 - 100);
    events.length = 0;
    assert.equal(await send('two'), 'started');
    await heard('two');
    assert.deepEqual(bgNow().map((s) => s.sessionId), [nativeId], logs.join('\n'));
    assert.notEqual(bgNow()[0].pid, pid);
    assert.ok(!events.some((e) => e.k === 'ended'), 'stopped only to be resumed: not said to the sender');

    // Esc or an API error can end a turn without Stop. Claude is idle
    // even though the last hook still says it was working.
    await until('idle after the interrupted turn', idle);
    T.writePresence(key, { state: 'working' });
    stale();
    events.length = 0;
    assert.equal(await send('after an interruption'), 'started');
    await heard('after an interruption');
    assert.equal(T.hasMail(key), false);
    assert.equal(bgNow().length, 1);

    // At work: left for its next hook, also when it was already waiting there.
    await until('idle again', idle);
    const list = bgNow();
    writeFileSync(process.env.FAKE_BG_STATE!, JSON.stringify([{ ...list[0], status: 'busy' }]));
    T.writePresence(key, { state: 'working' });
    stale();
    assert.match(await send('three'), /^delivered: the session is working/);
    stale();
    await svc.relayTerminals();
    assert.equal(T.hasMail(key), true, 'still there for its hooks');
    assert.ok(T.openInTerminal(key), 'known to be open again');
    assert.equal(bgNow()[0].pid, list[0].pid);
    T.takeInbox(key);

    // At work without sf's hooks: refused, not copied.
    T.removePresence(key);
    await assert.rejects(send('four'), /open on this machine, without sf's hooks/);

    // Closed a moment ago: resumed at once, however fresh its transcript, and though its end hook was cut short.
    spawnSync(process.execPath, [FAKE, 'stop', list[0].id]);
    writeFileSync(transcript, '');
    T.writePresence(key, { state: 'idle' });
    writeFileSync(path.join(T.terminalsDir(), `${key}.waiter`), `${spawnSync(process.execPath, ['-e', '']).pid}-1`);
    events.length = 0;
    outbox();
    savePolicy({ maxSessions: 1 });
    try {
      assert.equal(await send('five'), 'started', 'resuming the same session needs no extra slot');
    } finally {
      savePolicy({ maxSessions: 4 });
    }
    await heard('five');
    assert.equal(bgNow().length, 1);

    // Closed while the message was on its way to its hooks: resumed for it, without waiting until its file is old.
    await until('idle again', idle);
    spawnSync(process.execPath, [FAKE, 'stop', list[0].id]);
    T.writePresence(key, { state: 'idle' });
    writeFileSync(path.join(T.terminalsDir(), `${key}.waiter`), `${spawnSync(process.execPath, ['-e', '']).pid}-1`);
    T.deliver(key, { session, agent: 'claude', account: 'default', nativeId, from: 'laptop', by: 'user', text: 'six', at: '' });
    await svc.relayTerminals();
    assert.equal(T.hasMail(key), true, 'a moment ago: its hook may still be starting');
    utimesSync(path.join(T.terminalsDir(), key), Date.now() / 1000 - 100, Date.now() / 1000 - 100);
    events.length = 0;
    await svc.relayTerminals();
    await heard('six');
    assert.equal(bgNow().length, 1);
  } finally {
    endAll();
    svc.closeAll();
  }
});

test('a copy Claude Code starts all the same is stopped, and does not get the message', { skip: noBg }, async () => {
  reset();
  endAll();
  savePolicy({ enabled: true, terminals: true });
  personal();
  await until('its first turn ends', () => bgNow()[0]?.status === 'idle');
  const { id, sessionId } = bgNow()[0];
  await assert.rejects(bgStart({ dir: tmp, cwd: tmp, resume: sessionId, binary: FAKE }), /already running/);
  spawnSync(process.execPath, [FAKE, 'stop', id]);
  const token = 'abcdabcdabcdabcd';
  T.leaveStart(token, { machine: B, account: 'default', message: { agent: 'claude', account: 'default', nativeId: sessionId, session: 's1', from: 'laptop', by: 'user', text: 'only once', at: '' } });
  process.env.FAKE_BG_COPY = '1';
  try {
    await assert.rejects(bgStart({ dir: tmp, cwd: tmp, token, resume: sessionId, binary: FAKE }), /started a copy, which sf stopped/);
    assert.deepEqual(bgNow().map((s) => s.pid), [null, null]);
    assert.ok(T.takeStart(token, sessionId), 'the message is still there for the session it is for');
  } finally {
    delete process.env.FAKE_BG_COPY;
    endAll();
  }
});

test('daemon: a background session’s approval withheld during redaction is shown once it can be, while its hook waits', owned(async () => {
  reset();
  savePolicy({ enabled: true });
  setSecret('refresh-token', 'rt');
  const fake = fakeSupabase();
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const client = await new RemoteClient({ api: sb().api, sb: sb(), keys, cfg: { url: '', anonKey: '', machineId: A } }).init();
  const session = cloudId(B, 'claude', 'default', NATIVE);
  T.writeOwner(KEY, { session, dir: tmp });
  const svc = new RemoteService(sb(), keys, dkB, B, { binaries: { claude: FAKE }, claudeBg: true, sessions: () => [] });
  const cwd = mkdtempSync(path.join(tmp, 'withheld-'));
  const env = path.join(cwd, '.env');
  unreadable(env);
  const ask = () => {
    let open = true;
    const hook = runHook('claude', 'perm', { session_id: NATIVE, cwd, tool_name: 'Bash', tool_input: { command: 'npm publish' } }, { pollMs: 5, parentAlive: () => open });
    return { hook, leave: () => (open = false) };
  };
  const seen = async (ok: (request: string) => boolean) => {
    let w: Awaited<ReturnType<typeof client.waitingOn>>;
    await until('the prompt', () => w && ok(w.request), async () => {
      await svc.tick();
      w = await client.waitingOn(session);
    });
    return w!;
  };

  const first = ask();
  const hidden = await seen(() => true);
  assert.match(hidden.request, /^note-redaction-/);
  assert.ok(!hidden.text.includes('npm publish'));
  assert.equal(svc.busy, false, 'its hook asks again, so nothing has to stay');
  rmSync(env);
  const shown = await seen((r) => r.startsWith('perm-'));
  assert.match(shown.text, /npm publish/);
  const notices = (await client.events(session)).filter((x) => x.ev.k === 'waiting' && x.ev.request.startsWith('note-'));
  assert.equal(notices.length, 1, 'said once, however often it is tried');
  await svc.run({ kind: 'answer', session, agent: 'claude', account: 'default', nativeId: NATIVE, request: shown.request, decision: 'allow' } as any, 'laptop');
  assert.match((await first.hook).stdout!, /"allow"/);

  // Its hook ended: nothing left to show.
  unreadable(env);
  const second = ask();
  await seen((r) => r.startsWith('note-redaction-'));
  second.leave();
  await second.hook;
  await svc.tick();
  assert.equal(await client.waitingOn(session), undefined);
}));

test('daemon: what its person types answers a background session’s question; nothing else does', owned(async () => {
  reset();
  savePolicy({ enabled: true });
  const session = cloudId(B, 'claude', 'default', NATIVE);
  T.writeOwner(KEY, { session, dir: tmp });
  await runHook('claude', 'prompt', { session_id: NATIVE, prompt: 'pick one' });
  const fake = fakeSupabase();
  const entry: any = { id: 'q1', agent: 'claude', account: 'default', nativeId: NATIVE, cwd: tmp, path: path.join(tmp, 'none.jsonl'), updatedAt: '' };
  const svc = new RemoteService(new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl), keys, dkB, B, { binaries: { claude: FAKE }, claudeBg: true, sessions: () => [entry] });
  const hook = runHook('claude', 'perm', { session_id: NATIVE, tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?' }] } }, { pollMs: 5, parentAlive: () => true });
  await until('the question', () => Boolean(T.shownQuestion(KEY)), async () => {});
  const { request, at } = T.shownQuestion(KEY)!;
  const to = { session, agent: 'claude', account: 'default', nativeId: NATIVE };
  const send = (more: object) => svc.run({ kind: 'send', ...to, ...more } as any, 'laptop');
  assert.match(await send({ text: 'yes', by: 'agent' }), /only its user answers one/);
  assert.match(await send({ text: 'before', by: 'user', typed: at - 1000 }), /asked a question after this was written/);
  await assert.rejects(svc.run({ kind: 'answer', ...to, request, decision: 'allow' } as any, 'laptop'), /needs an answer in words/);
  assert.equal(await send({ text: 'the first', by: 'user', typed: at + 1000 }), 'answered the question');
  assert.equal(JSON.parse((await hook).stdout!).hookSpecificOutput.decision.updatedInput.answers['Which?'], 'the first');
  assert.deepEqual(T.takeInbox(KEY).map((m) => m.text), ['yes', 'before'], 'the others are messages like any other');
}));

test('daemon: the sender hears when a session never read the message it was started with', { skip: noBg }, async () => {
  reset();
  endAll();
  savePolicy({ enabled: true, terminals: true });
  personal(false); // no hooks of sf's
  await until('its first turn ends', () => bgNow()[0]?.status === 'idle');
  const { id, sessionId: nativeId } = bgNow()[0];
  spawnSync(process.execPath, [FAKE, 'stop', id]);
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  const session = cloudId(B, 'claude', 'default', nativeId);
  const entry: any = { id: 'k3f9', agent: 'claude', account: 'default', nativeId, cwd: tmp, path: path.join(tmp, 'none.jsonl'), updatedAt: '' };
  const svc = new RemoteService(sb(), keys, dkB, B, { binaries: { claude: FAKE }, claudeBg: true, sessions: () => [entry] });
  try {
    assert.equal(await svc.run({ kind: 'send', session, agent: 'claude', account: 'default', nativeId, text: 'anyone there?' } as any, 'laptop'), 'started');
    // And one for a new session, which had no id yet.
    T.leaveStart('fedcfedcfedcfedc', { machine: B, account: 'default', message: { agent: 'claude', account: 'default', from: 'laptop', by: 'user', text: 'new', at: '' } });
    T.writeOwner(KEY, { session: 's-new', start: 'fedcfedcfedcfedc' });
    for (const n of readdirSync(T.inboxDir())) utimesSync(path.join(T.inboxDir(), n), 1, 1);
    await svc.tick();
    const client = await new RemoteClient({ api: sb().api, sb: sb(), keys, cfg: { url: '', anonKey: '', machineId: A } }).init();
    for (const s of [session, 's-new']) assert.match(((await client.events(s)).at(-1)?.ev as any)?.text ?? '', /did not read your message/, s);
    assert.deepEqual(readdirSync(T.inboxDir()), []);
  } finally {
    endAll();
    svc.closeAll();
  }
});

test('daemon: a new Claude session runs in the background, survives sf, is approved, woken, stopped and resumed', { skip: noBg }, async () => {
  reset();
  rmSync(process.env.FAKE_BG_STATE!, { force: true });
  const home = process.env.SF_HOME_OVERRIDE!;
  const work = path.join(home, 'code', 'shop');
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const client = await new RemoteClient({ api: sb().api, sb: sb(), keys, cfg: { url: '', anonKey: '', machineId: A } }).init();
  const known: any[] = [{ agent: 'claude', account: 'default', nativeId: 'x', cwd: work, path: 'x', updatedAt: '' }];
  const logs: string[] = [];
  const service = () =>
    new RemoteService(sb(), keys, dkB, B, {
      log: (s) => logs.push(s),
      binaries: { claude: FAKE },
      claudeBg: true,
      sessions: () => known,
      upload: async (e) => {
        fake.tables.sf_sessions.push({ id: cloudId(B, e.agent, e.account, e.nativeId), machine_id: B, agent: e.agent, account: e.account, native_id: e.nativeId });
        return true;
      },
    });
  let svc = service();
  savePolicy({ enabled: true, start: true, terminals: false });
  const pump = setInterval(() => void svc.tick().catch(() => undefined), 20);
  const bgState = (): any[] => (existsSync(process.env.FAKE_BG_STATE!) ? JSON.parse(readFileSync(process.env.FAKE_BG_STATE!, 'utf8')) : []);
  // sf inbox --follow, from the start: one line each time the session comes to need you.
  const alerts: any[] = [];
  const stopAlerts = new AbortController();
  const following = client.followInbox((it) => alerts.push(it), { signal: stopAlerts.signal, pollMs: 20, WebSocket: null });
  // A person reads an alert before answering; the test does too, so no state goes by unseen between two looks.
  const alerted = async (last: string) => {
    for (let i = 0; i < 200 && !alerts.some((a) => a.last === last || a.waiting?.text === last); i++) await new Promise((r) => setTimeout(r, 20));
  };
  try {
    const seen: any[] = [];
    let entry: any;
    const sent = await client.start(client.machine('mini'), { agent: 'claude', dir: 'shop', text: 'please RUN_TOOL', name: 'Clean the build folder' });
    const first = await client.follow(sent, (ev) => seen.push(ev), {
      pollMs: 20,
      maxMs: 15000,
      onStarted: (s) => {
        known.push({ agent: 'claude', account: s.account, nativeId: s.nativeId, cwd: s.cwd, path: 'y', updatedAt: '' });
        entry = client.startedEntry(client.machine('mini'), 'claude', s);
        return entry.remoteId!;
      },
    });
    assert.equal(first, 'waiting', JSON.stringify(seen) + logs.join('\n'));
    const [bg] = bgState();
    assert.equal(realpathSync(bg.cwd), realpathSync(work), 'the folder it was started in (macOS: /var is /private/var)');
    assert.equal(bg.name, 'Clean the build folder', 'named as the sender asked, so lists show the topic');
    assert.ok(!readFileSync(process.env.FAKE_AGENT_LOG!, 'utf8').includes('RUN_TOOL'), 'the message never goes on a command line');
    const waiting = seen.find((e) => e.k === 'waiting');
    await alerted('Bash: rm -rf build');
    assert.equal(waiting.text, 'Bash: rm -rf build');
    assert.equal(fake.tables.sf_sessions.find((r: any) => r.id === entry.remoteId)?.state, 'waiting');

    // sf stops (an upgrade, a crash): the session goes on without it, and the next run answers it.
    clearInterval(pump);
    svc.closeAll();
    svc = service();
    const pump2 = setInterval(() => void svc.tick().catch(() => undefined), 20);
    try {
      const ans = await client.send(entry, (ref) => ({ kind: 'answer', request: waiting.request, decision: 'allow', ...ref }));
      const after: any[] = [];
      assert.equal(await client.follow(ans, (ev) => after.push(ev), { pollMs: 20, maxMs: 15000 }), 'done', JSON.stringify(after) + logs.join('\n'));
      assert.ok(after.some((e) => e.k === 'text' && e.text === 'tool ran: rm -rf build'), JSON.stringify(after));
      await alerted('tool ran: rm -rf build');

      // Idle: a message wakes it through its waiting hook.
      const hi = await client.send(entry, (ref) => ({ kind: 'send', text: 'hello again', ...ref }));
      const woke: any[] = [];
      assert.equal(await client.follow(hi, (ev) => woke.push(ev), { pollMs: 20, maxMs: 15000 }), 'done', JSON.stringify(woke) + logs.join('\n'));
      assert.ok(woke.some((e) => e.k === 'text' && e.text === 'echo: hello again'), JSON.stringify(woke));
      await alerted('echo: hello again');

      // Its hooks silent for longer than sf believes them (one long command): Claude Code still says that it runs.
      T.removePresence(T.terminalKey('claude', bg.sessionId));
      // Stopped with sf stop: claude stop. A message later wakes the same session, with no flags (else a copy).
      const stop = await client.send(entry, (ref) => ({ kind: 'stop', ...ref }));
      for (let i = 0; i < 200 && !(await client.result(stop.row.id))?.status; i++) await new Promise((r) => setTimeout(r, 20));
      assert.match((await client.result(stop.row.id))!.message, /stopped/);
      assert.equal(bgState()[0].pid, null);
      const back = await client.send(entry, (ref) => ({ kind: 'send', text: 'are you back', ...ref }));
      const again: any[] = [];
      assert.equal(await client.follow(back, (ev) => again.push(ev), { pollMs: 20, maxMs: 15000 }), 'done', JSON.stringify(again) + logs.join('\n'));
      assert.ok(again.some((e) => e.k === 'text' && e.text === 'echo: are you back'));
      assert.deepEqual(bgState().map((s) => s.sessionId), [bg.sessionId], 'the same session, not a copy');
    } finally {
      clearInterval(pump2);
    }
    await alerted('echo: are you back');
    const said = alerts.map((a) => (a.state === 'waiting' ? `waiting:${a.waiting.text}` : `${a.state}:${a.last}`));
    assert.deepEqual(said.filter((x) => !x.startsWith('idle:undefined')), ['waiting:Bash: rm -rf build', 'idle:tool ran: rm -rf build', 'idle:echo: hello again', 'idle:echo: are you back'], JSON.stringify(alerts));
    const everything = JSON.stringify([fake.tables.sf_commands, fake.tables.sf_live]);
    for (const plain of ['rm -rf build', 'hello again']) assert.ok(!everything.includes(plain), `Supabase saw "${plain}"`);

    // Started without a name: one that says nothing, since a name goes on Claude's command line and the message never does.
    const plain = await client.start(client.machine('mini'), { agent: 'claude', dir: 'shop', text: 'keep OUR_PLAN to yourself' });
    for (let i = 0; i < 400 && !(await client.result(plain.row.id)); i++) {
      await svc.tick();
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal((await client.result(plain.row.id))?.status, 'done', logs.join('\n'));
    assert.match(bgState().find((s) => s.sessionId !== bg.sessionId).name, /^sf-[0-9a-f]{8}$/);
    assert.ok(!readFileSync(process.env.FAKE_AGENT_LOG!, 'utf8').includes('OUR_PLAN'), 'nothing of the message is on a command line');
  } finally {
    stopAlerts.abort();
    await following;
    clearInterval(pump);
    for (const s of bgState()) if (s.pid) try { process.kill(-s.pid, 'SIGTERM'); } catch { /* gone */ }
    svc.closeAll();
  }
});
