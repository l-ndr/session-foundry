import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { unreadable } from './unreadable.js';
import { fakeBin } from './fake-bin.js';

// Messages to sessions open in a terminal (sf remote on): the hooks, the daemon's side, and the check.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-terminal-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
// Run by an agent or a person, these send as a person (chatId).
for (const v of ['SF_CHAT', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete process.env[v];
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
process.env.FAKE_AGENT_LOG = path.join(tmp, 'agent.log');
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { cloudId, nodePath } = await import('../src/util.js');
const { keyTag, nameTag } = await import('../src/remote/device.js');
const { RemoteService } = await import('../src/remote/service.js');
const { RemoteClient } = await import('../src/remote/client.js');
const { savePolicy } = await import('../src/remote/policy.js');
const { runHook } = await import('../src/remote/hook.js');
const T = await import('../src/remote/terminal.js');
const { installHooks, uninstallHooks, hooksStatus, hookEntries, hookScript, nativeHooks } = await import('../src/hooks.js');
const { nativeCheck } = await import('../src/sync/daemon.js');
const { listSessions } = await import('../src/catalog.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const FAKE_CLAUDE = fakeBin('fake-claude.mjs');
const NATIVE = '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6';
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

const msg = (text: string, session = 's1') => ({ session, agent: 'claude' as const, account: 'default', nativeId: NATIVE, from: 'mini', by: 'user' as const, text, at: new Date().toISOString() });
const outbox = () => T.takeOutbox().map(({ file, out }) => (rmSync(file), out));
const reset = () => {
  for (const d of ['terminals', 'inbox', 'outbox']) rmSync(path.join(process.env.SF_STATE_DIR!, d), { recursive: true, force: true });
};

/** The hooks as the agent runs them: Node's runHook, or the native check's --hook (Node only when there is something to say). */
const nativeHook = async (agent: string, event: string, input: unknown) => {
  const r = spawnSync(nativeHooks()!, ['--hook', process.env.SF_STATE_DIR!, process.execPath, hookScript(), agent, event], { input: JSON.stringify(input), encoding: 'utf8' });
  return { code: r.status ?? 0, ...(r.stdout ? { stdout: r.stdout } : {}), ...(r.stderr ? { stderr: r.stderr } : {}) };
};
for (const [name, hook] of [['Node', runHook], ['native', nativeHook]] as const) {
  test(`${name} hooks: a message reaches the agent after a tool call, and its reply goes back`, { skip: name === 'native' && !nativeHooks() && 'not built; npm run native' }, async () => {
    reset();
    savePolicy({ enabled: true, terminals: true });
    const input = { session_id: NATIVE };
    assert.deepEqual(await hook('claude', 'start', input), { code: 0 });
    assert.equal(T.readPresence(KEY)?.state, 'idle');
    assert.deepEqual(await hook('claude', 'tool', input), { code: 0 }, 'nothing waiting: nothing said');
    assert.equal(T.readPresence(KEY)?.state, 'working');

    T.deliver(KEY, msg('also run the tests'));
    const r = await hook('claude', 'tool', input);
    const ctx = JSON.parse(r.stdout!).hookSpecificOutput;
    assert.equal(ctx.hookEventName, 'PostToolUse');
    assert.match(ctx.additionalContext, /machine "mini"[\s\S]*also run the tests/);
    assert.equal(T.hasMail(KEY), false, 'taken once');
    assert.deepEqual(outbox(), [{ session: 's1', events: [{ k: 'user', text: 'also run the tests' }] }]);

    await hook('claude', 'stop', { ...input, last_assistant_message: 'tests pass' });
    assert.deepEqual(outbox(), [{ session: 's1', events: [{ k: 'text', text: 'tests pass' }, { k: 'done' }] }]);
    assert.deepEqual(T.readPresence(KEY), { state: 'idle', at: T.readPresence(KEY)!.at }, 'nobody waits for the next reply');
    await hook('claude', 'stop', { ...input, last_assistant_message: 'something else' });
    assert.deepEqual(outbox(), [], 'only the reply to sf’s message goes back');
  });

  test(`${name} hooks: one terminal turn answers every message it took, even after background work`,
    { skip: name === 'native' && !nativeHooks() && 'not built; npm run native' }, async () => {
      reset();
      savePolicy({ enabled: true, terminals: true });
      const input = { session_id: NATIVE };
      for (const id of ['one', 'two']) T.deliver(KEY, { ...msg(id), commands: [id] });
      await hook('claude', 'tool', input);
      await hook('claude', 'stop', { ...input, background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'build' }] });
      await hook('claude', 'tool', input);
      await hook('claude', 'stop', { ...input, last_assistant_message: 'both' });
      const events = T.takeOutbox().flatMap(({ out }) => out.events);
      assert.deepEqual(events.map((e) => e.k), ['user', 'user', 'background', 'text', 'done']);
      for (const ev of events) assert.deepEqual(ev.commands, ['one', 'two']);
      assert.equal(T.readPresence(KEY)?.commands, undefined);
    });

  test(`${name} hooks: at the end of a turn, Claude gets context and Codex a block, so the turn goes on`, { skip: name === 'native' && !nativeHooks() && 'not built; npm run native' }, async () => {
    reset();
    savePolicy({ enabled: true, terminals: true });
    T.deliver(KEY, msg('one more thing'));
    const c = JSON.parse((await hook('claude', 'stop', { session_id: NATIVE })).stdout!);
    assert.equal(c.hookSpecificOutput.hookEventName, 'Stop');
    assert.match(c.hookSpecificOutput.additionalContext, /one more thing/);
    const codexKey = T.terminalKey('codex', 'cdx-1');
    T.deliver(codexKey, { ...msg('one more thing'), agent: 'codex', nativeId: 'cdx-1' });
    const x = JSON.parse((await hook('codex', 'stop', { session_id: 'cdx-1' })).stdout!);
    assert.equal(x.decision, 'block');
    assert.match(x.reason, /one more thing/);
    // Typed prompts carry a waiting message along.
    T.deliver(KEY, msg('and this'));
    const p = JSON.parse((await hook('claude', 'prompt', { session_id: NATIVE })).stdout!);
    assert.equal(p.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  });

  test(`${name} hooks: a message sent with --now stops the next step, and is a block after one`, { skip: name === 'native' && !nativeHooks() && 'not built; npm run native' }, async () => {
    reset();
    savePolicy({ enabled: true, terminals: true });
    const input = { session_id: NATIVE };
    await hook('claude', 'start', input);
    // A plain message waits for the step to finish: before it, nothing is taken.
    T.deliver(KEY, msg('when you can'));
    assert.deepEqual(await hook('claude', 'pre', input), { code: 0 });
    assert.equal(T.hasMail(KEY), true);
    T.takeInbox(KEY);

    T.deliver(KEY, { ...msg('stop and look at this'), now: true });
    const pre = JSON.parse((await hook('claude', 'pre', input)).stdout!).hookSpecificOutput;
    assert.equal(pre.hookEventName, 'PreToolUse');
    assert.equal(pre.permissionDecision, 'deny', 'the step about to run does not');
    assert.match(pre.permissionDecisionReason, /stop and look at this[\s\S]*carry on with what you were doing/);
    assert.equal(T.hasMail(KEY), false);
    assert.deepEqual(outbox(), [{ session: 's1', events: [{ k: 'user', text: 'stop and look at this' }] }]);

    T.deliver(KEY, { ...msg('and now this'), now: true });
    const after = JSON.parse((await hook('codex', 'tool', { session_id: 'cdx-2' })).stdout ?? '{}');
    assert.deepEqual(after, {}, 'another session’s mail is not taken');
    const post = JSON.parse((await hook('claude', 'tool', input)).stdout!);
    assert.equal(post.decision, 'block');
    assert.match(post.reason, /and now this[\s\S]*carry on/);
    outbox();
  });

  test(`${name} hooks: do nothing while terminal messages are off, or without a session id`, { skip: name === 'native' && !nativeHooks() && 'not built; npm run native' }, async () => {
    reset();
    savePolicy({ enabled: true, terminals: false });
    T.deliver(KEY, msg('hello'));
    assert.deepEqual(await hook('claude', 'tool', { session_id: NATIVE }), { code: 0 });
    assert.equal(T.readPresence(KEY), undefined, 'leaves no trace that would have the daemon look');
    assert.equal(T.hasMail(KEY), true);
    savePolicy({ enabled: false, terminals: true });
    assert.deepEqual(await hook('claude', 'tool', { session_id: NATIVE }), { code: 0 });
    assert.equal(T.hasMail(KEY), true);
    savePolicy({ enabled: true, terminals: true });
    assert.deepEqual(await hook('claude', 'tool', {}), { code: 0 });
    assert.equal(T.terminalKey('claude', '../../etc/passwd'), 'claude-etcpasswd');
  });
}

test('messages say who wrote them, and only the person’s own are passed on as theirs', () => {
  const by = (b: 'user' | 'agent' | 'teammate', text = 'yes, open it') => ({ ...msg(text), by: b });
  assert.match(T.forAgent([by('user')]), /^Message from your user, who typed it at a terminal on their machine "mini"/);
  assert.doesNotMatch(T.forAgent([by('user')]), /not your user's approval/);
  for (const b of ['agent', 'teammate'] as const) {
    const t = T.forAgent([by(b)]);
    assert.doesNotMatch(t, /from your user,/, b);
    assert.match(t, /not your user's approval of anything/, b);
    assert.match(T.asTurn('yes, open it', by(b)), /^yes, open it\n\n\(Sent with [\s\S]*not your user's approval/, b);
  }
  assert.equal(T.asTurn('yes, open it', by('user')), 'yes, open it');
  // Several at once: each under who wrote it.
  const both = T.forAgent([by('user', 'one'), by('user', 'two'), by('agent', 'three')]);
  assert.equal(both.match(/Message from/g)!.length, 2);
  assert.match(both, /one\n\ntwo\n\nMessage from another agent[\s\S]*three[\s\S]*not your user's approval/);
});

test('waiting hook: wakes an idle Claude session, never one in a turn, and one at a time', async () => {
  reset();
  savePolicy({ enabled: true, terminals: true });
  await runHook('claude', 'start', { session_id: NATIVE });
  const fast = { pollMs: 10, maxMs: 5000, parentAlive: () => true };
  const w = runHook('claude', 'wait', { session_id: NATIVE }, fast);
  await new Promise((r) => setTimeout(r, 50));
  T.deliver(KEY, msg('wake up'));
  const r = await w;
  assert.equal(r.code, 2);
  assert.match(r.stderr!, /wake up/);
  // Claude Code says a wake is not user input: the message agrees, and says what to do about an approval.
  assert.match(r.stderr!, /does not count as user input and approves nothing[\s\S]*typing in this session/);
  assert.equal(T.readPresence(KEY)?.replyTo, 's1');

  // In a turn, the turn's own hooks take it.
  const w2 = runHook('claude', 'wait', { session_id: NATIVE }, { ...fast, maxMs: 300 });
  T.deliver(KEY, msg('later'));
  assert.equal((await w2).code, 0);
  assert.equal(T.hasMail(KEY), true);
  T.takeInbox(KEY);

  // A newer waiter takes over; the agent going away ends it too.
  await runHook('claude', 'stop', { session_id: NATIVE });
  const older = runHook('claude', 'wait', { session_id: NATIVE }, fast);
  await new Promise((r) => setTimeout(r, 30));
  const newer = runHook('claude', 'wait', { session_id: NATIVE }, { ...fast, parentAlive: () => false });
  assert.deepEqual(await older, { code: 0 });
  assert.deepEqual(await newer, { code: 0 });

  // Closing the session: the sender learns, and the session is gone.
  T.writePresence(KEY, { state: 'working', replyTo: 's1' });
  outbox();
  await runHook('claude', 'end', { session_id: NATIVE });
  assert.equal(T.readPresence(KEY), undefined);
  assert.deepEqual(outbox(), [{ session: 's1', events: [{ k: 'ended' }] }]);
});

test('daemon: a message for a session open in a terminal goes through its hooks, and the reply comes back', async () => {
  reset();
  const home = process.env.SF_HOME_OVERRIDE!;
  const proj = path.join(home, '.claude', 'projects', '-home-dev-acme-app');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, `${NATIVE}.jsonl`);
  cpSync(path.join(FIX, `${NATIVE}.jsonl`), file);
  utimesSync(file, new Date(), new Date()); // just written: looks open

  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB));
  const session = cloudId(B, 'claude', 'default', NATIVE);
  fake.tables.sf_sessions.push({ id: session, machine_id: B, agent: 'claude', account: 'default', native_id: NATIVE, updated_at: new Date().toISOString() });
  setSecret('content-key', 'unused');
  fake.tables.sf_machines.push({ id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const client = await new RemoteClient({ api: sb.api, sb, keys, cfg: { url: '', anonKey: '', machineId: A } }).init();
  const logs: string[] = [];
  const svc = new RemoteService(sb, keys, dkB, B, { log: (s) => logs.push(s), binaries: { claude: FAKE_CLAUDE }, sessions: () => listSessions() });
  const entry = { ...listSessions()[0], path: `remote:${session}`, remoteId: session, machineId: B, machine: 'mini' };
  const result = async (id: string) => {
    await svc.tick();
    return client.result(id);
  };

  // Open in a terminal without sf's hooks: refused, with what to do.
  savePolicy({ enabled: true, terminals: false });
  const r0 = await client.send(entry, (ref) => ({ kind: 'send', text: 'hi', ...ref }));
  assert.match((await result(r0.row.id))!.message, /moments ago, .*send again in 2 minutes.*run "sf remote on" there/);

  // Hooks there, but terminal messages turned off: refused.
  T.writePresence(KEY, { state: 'idle' });
  const r1 = await client.send(entry, (ref) => ({ kind: 'send', text: 'hi', ...ref }));
  assert.match((await result(r1.row.id))!.message, /run "sf remote on" there/);

  // On: left for the hooks, and the sender is told how it arrives.
  savePolicy({ enabled: true, terminals: true });
  const sent = await client.send(entry, (ref) => ({ kind: 'send', text: 'please also update the README', ...ref }));
  const notes: string[] = [];
  const seen: string[] = [];
  const follow = client.follow(sent, (ev) => seen.push(ev.k === 'text' ? `text:${ev.text}` : ev.k), { pollMs: 10, onNote: (n) => notes.push(n) });
  assert.equal((await result(sent.row.id))!.status, 'done');
  assert.equal(T.hasMail(KEY), true);
  assert.ok(!readFileSync(process.env.FAKE_AGENT_LOG!, { encoding: 'utf8', flag: 'a+' }).includes(NATIVE), 'not hosted: the terminal has it');

  assert.equal(JSON.parse(readFileSync(path.join(T.inboxDir(), KEY), 'utf8')).by, 'user');

  // The session's hooks, as the agent runs them.
  T.writePresence(KEY, { state: 'working' });
  const got = JSON.parse((await runHook('claude', 'tool', { session_id: NATIVE })).stdout!);
  assert.match(got.hookSpecificOutput.additionalContext, /please also update the README/);
  // The turn ends with a build left running: not done, so the sender still waits for the reply that follows it.
  await runHook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'building', background_tasks: [{ id: 'b1', type: 'shell', status: 'running', description: 'long build' }] });
  for (let i = 0; i < 500 && seen.at(-1) !== 'background'; i++) {
    await svc.tick();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(fake.tables.sf_sessions[0].state, 'running');
  assert.equal(T.readPresence(KEY)?.state, 'idle', 'a message still wakes it');
  await runHook('claude', 'prompt', { session_id: NATIVE, prompt: '<task-notification>' });
  await runHook('claude', 'stop', { session_id: NATIVE, last_assistant_message: 'README updated', background_tasks: [] });
  for (let i = 0; i < 500 && seen.at(-1) !== 'done'; i++) {
    await svc.tick();
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(await follow, 'done');
  assert.deepEqual(seen, ['user', 'text:building', 'background', 'text:README updated', 'done']);
  assert.match(notes[0], /idle in a terminal there and wakes up for it.*never as the user's approval.*types it in the session itself .*sf attach/);
  assert.equal(fake.tables.sf_sessions[0].state, 'idle');
  assert.equal(readdirSync(T.outboxDir()).length, 0);
  const everything = JSON.stringify([fake.tables.sf_commands, fake.tables.sf_live]);
  for (const plain of ['README']) assert.ok(!everything.includes(plain), `Supabase saw "${plain}"`);

  // The terminal closed before its hooks took the message: the daemon resumes the session instead.
  const late = await client.send(entry, (ref) => ({ kind: 'send', text: 'are you there', ...ref }));
  await result(late.row.id);
  assert.equal(T.hasMail(KEY), true);
  await runHook('claude', 'end', { session_id: NATIVE });
  const old = new Date(Date.now() - 3600_000);
  utimesSync(file, old, old);
  for (let i = 0; i < 100 && !(await client.events(session)).some((x) => x.ev.k === 'text' && x.ev.text === 'echo: are you there'); i++) {
    await svc.tick();
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok((await client.events(session)).some((x) => x.ev.k === 'text' && x.ev.text === 'echo: are you there'), logs.join('\n'));
  assert.equal(T.hasMail(KEY), false);
  svc.closeAll();

  // The same after sf remote off: nothing starts here for another machine, and the sender hears why.
  T.deliver(KEY, { session, agent: 'claude', account: 'default', nativeId: NATIVE, from: 'laptop', by: 'user', text: 'too late', at: new Date().toISOString() });
  savePolicy({ enabled: false });
  await svc.tick();
  assert.ok(!svc.hosting);
  assert.equal(T.hasMail(KEY), false);
  assert.ok((await client.events(session)).some((x) => x.ev.k === 'error' && /could not resume it: remote control was turned off/.test(x.ev.text)));
});

test('a reply from a hook is redacted with its folder\'s .env, and kept until Supabase has it, once', async () => {
  reset();
  const repo = mkdtempSync(path.join(tmp, 'repo-'));
  const secret = ['plain', 'looking', 'value'].join('-');
  writeFileSync(path.join(repo, '.env'), `GREETING=${secret}\n`);
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  let drop = 'before';
  const impl = (async (url: any, init: any) => {
    if (!String(url).endsWith('/live_send') || !drop) return fake.impl(url, init);
    // The provider out of reach, then a connection lost after the rows were in.
    if (drop === 'after') await fake.impl(url, init);
    throw new Error(`dropped ${drop}`);
  }) as typeof fetch;
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl);
  fake.tables.sf_machines.push(machine(B, 'mini', dkB), { id: A, name: 'laptop', platform: 'test', last_seen: new Date().toISOString() });
  const session = cloudId(B, 'claude', 'default', NATIVE);
  savePolicy({ enabled: true, terminals: true });
  T.writePresence(KEY, { state: 'working', replyTo: session });
  await runHook('claude', 'stop', { session_id: NATIVE, cwd: repo, last_assistant_message: `it says ${secret}` });
  const waiting = () => readdirSync(T.outboxDir()).length;

  const first = new RemoteService(sb, keys, dkB, B, { sessions: () => [] });
  await assert.rejects(first.tick(), /dropped before/);
  assert.equal(waiting(), 1, 'a run that ends here leaves the reply for the next');
  const svc = new RemoteService(sb, keys, dkB, B, { sessions: () => [] });
  drop = 'after';
  await assert.rejects(svc.tick(), /dropped after/);
  assert.equal(waiting(), 1);
  drop = '';
  await svc.tick();
  assert.equal(waiting(), 0);
  const client = await new RemoteClient({ api: sb.api, sb, keys, cfg: { url: '', anonKey: '', machineId: A } }).init();
  assert.deepEqual((await client.events(session)).map((x) => (x.ev.k === 'text' ? x.ev.text : x.ev.k)), ['it says [REDACTED:env_value]', 'done']);

  unreadable(path.join(repo, '.env'));
  T.report(KEY, { session, cwd: repo, events: [{ k: 'waiting', what: 'approval', request: 'r', text: secret }] });
  await svc.tick();
  const prompt = await client.waitingOn(session);
  assert.match(prompt!.request, /^note-/);
  assert.match(prompt!.text, /redaction failed/);
  assert.ok(!prompt!.text.includes(secret) && !prompt!.text.includes(repo));
  const { turnEvents } = await import('../src/remote/replies.js');
  const answer = { k: 'answered' as const, request: 'r', text: 'resolved' };
  assert.equal(turnEvents([prompt!, { ...answer, request: 'other' }]).at(-1)?.k, 'waiting');
  assert.deepEqual(turnEvents([prompt!, answer]), [answer]);
});

test('sf remote on is one switch: the policy and the hooks, and off takes both back', async () => {
  const { refreshAgents, remoteOff, remoteOn, remoteStatus } = await import('../src/remote/switch.js');
  mkdirSync(path.join(process.env.SF_HOME_OVERRIDE!, '.codex', 'sessions'), { recursive: true });
  const on = remoteOn();
  assert.match(on.said, /also to those open in a terminal/);
  assert.match(on.left!, /\/hooks/);
  const skill = path.join(process.env.SF_HOME_OVERRIDE!, '.agents', 'skills', 'sf-control');
  assert.ok(existsSync(skill), 'the agents here learn to use sf with it');
  assert.deepEqual(remoteStatus(), { ...remoteStatus(), enabled: true, start: true, terminals: true, skill: true, missingHooks: [] });
  // An update puts missing hooks back, but only where remote control is on.
  uninstallHooks();
  assert.ok(remoteStatus().missingHooks.length);
  assert.match(refreshAgents()!, /\/hooks/, 'Codex asks before it runs changed hooks');
  assert.deepEqual(remoteStatus().missingHooks, []);
  assert.equal(refreshAgents(), undefined);
  await remoteOff();
  refreshAgents();
  assert.equal(existsSync(skill), false);
  assert.ok(hooksStatus().every((h) => !h.installed));
  assert.deepEqual([remoteStatus().enabled, remoteStatus().start, remoteStatus().terminals], [false, false, false]);
});

test('sf remote on/off: adds sf’s hooks to every account, keeps the user’s own, and removes only sf’s', () => {
  const home = process.env.SF_HOME_OVERRIDE!;
  mkdirSync(path.join(home, '.claude'), { recursive: true });
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  const mine = { type: 'command', command: '/usr/local/bin/notify' };
  writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [mine] }] } }));
  const done = installHooks();
  assert.deepEqual(done.map((d) => d.account.agent).sort(), ['claude', 'codex']);
  installHooks(); // twice is the same as once
  const s = JSON.parse(readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(s.model, 'opus');
  assert.deepEqual(s.hooks.Stop[0].hooks, [mine]);
  const ours = s.hooks.Stop.slice(1).flatMap((g: any) => g.hooks);
  const state = process.env.SF_STATE_DIR!;
  const fast = nativeHooks();
  assert.deepEqual(ours[0], fast ? { type: 'command', command: fast, args: ['--hook', state, nodePath(), hookScript(), 'claude', 'stop'], timeout: 10 } : { type: 'command', command: nodePath(), args: [hookScript(), 'claude', 'stop', state], timeout: 10 });
  assert.equal(ours[1].asyncRewake, true);
  assert.deepEqual(ours[1].args, nativeHooks() ? ['--wait', state, nodePath(), hookScript()] : [hookScript(), 'claude', 'wait', state]);
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'SessionEnd']) assert.equal(s.hooks[ev].length, 1, ev);
  const c = JSON.parse(readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
  assert.match(c.hooks.PostToolUse[0].hooks[0].command, fast ? /--hook' '.*state' '.*hook-main\.js' 'codex' 'tool'$/ : /hook-main\.js' 'codex' 'tool' '.*state'$/);
  assert.ok(hooksStatus().every((x) => x.installed && x.current));
  // One of the hooks is missing: installed, but not current, so sf remote on is due again.
  const partial = JSON.parse(readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8'));
  delete partial.hooks.PreToolUse;
  writeFileSync(path.join(home, '.codex', 'hooks.json'), JSON.stringify(partial));
  assert.deepEqual(hooksStatus().find((x) => x.account.agent === 'codex')?.current, false);
  installHooks();
  assert.ok(hooksStatus().every((x) => x.installed && x.current));

  uninstallHooks();
  const after = JSON.parse(readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.deepEqual(after, { model: 'opus', hooks: { Stop: [{ hooks: [mine] }] } });
  assert.deepEqual(JSON.parse(readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')), {});
  assert.ok(hooksStatus().every((x) => !x.installed));

  writeFileSync(path.join(home, '.claude', 'settings.json'), '{ broken');
  assert.throws(() => installHooks(), /isn't valid JSON/);
  assert.equal(readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'), '{ broken');
  assert.deepEqual(JSON.parse(readFileSync(path.join(home, '.codex', 'hooks.json'), 'utf8')), {}, 'nor the others');
  rmSync(path.join(home, '.claude', 'settings.json'));
  writeFileSync(path.join(home, '.codex', 'hooks.json'), '{ broken');
  assert.throws(() => installHooks(), /isn't valid JSON/);
  assert.ok(!existsSync(path.join(home, '.claude', 'settings.json')), 'in whatever order they come');
  rmSync(path.join(home, '.codex', 'hooks.json'));
});

test("Codex's hook line reaches sf word for word, whatever is in the paths", { skip: process.platform === 'win32' && 'needs a POSIX shell' }, () => {
  // Codex runs a hook's command only through a shell. Everything a shell would act on, in the folder's name.
  const ran = path.join(tmp, 'the-shell-ran-this');
  const odd = path.join(tmp, `it's $HOME \`touch ${ran}\` $(touch ${ran}) "q" back\\slash !x; touch ${ran}`);
  mkdirSync(odd, { recursive: true });
  const script = path.join(odd, 'print.cjs');
  writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  const state = path.join(odd, 'state\\');
  const entry = (o: object) => hookEntries('codex', { hooks: undefined, ...o }).Stop[0].hooks[0] as { command: string; commandWindows: string };
  const { command } = entry({ node: process.execPath, script, state });
  for (const shell of ['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/fish'].filter((sh) => existsSync(sh))) {
    const r = spawnSync(shell, ['-c', command], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(r.stdout || 'null'), ['codex', 'stop', state], `${shell}: ${r.stderr}`);
  }
  assert.ok(!existsSync(ran), 'nothing in a path was run');
  // Windows: cmd.exe takes the line in quotes of its own, and the program reads a backslash before a quote as escaping it.
  const win = entry({ node: 'C:\\Program Files\\nodejs\\node.exe', script: 'C:\\Users\\a&b\\sf\\hook-main.js', state: 'D:\\sf state\\' });
  assert.equal(win.commandWindows, '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\a&b\\sf\\hook-main.js" "codex" "stop" "D:\\sf state\\\\"');
});

const native = nativeCheck();
test('native waiting hook: wakes an idle Claude session through Node, and keeps out of claude -p', { skip: !nativeHooks() && 'not built; npm run native' }, async () => {
  reset();
  savePolicy({ enabled: true, terminals: true });
  await runHook('claude', 'start', { session_id: NATIVE });
  const { spawn } = await import('node:child_process');
  const run = (env: Record<string, string> = {}) => {
    const p = spawn(nativeHooks()!, ['--wait', process.env.SF_STATE_DIR!, process.execPath, hookScript()], { env: { ...process.env, ...env } });
    p.stdin.end(JSON.stringify({ session_id: NATIVE, hook_event_name: 'Stop' }));
    // It may end without reading its input (hosted, unattended), before this has written it.
    p.stdin.on('error', () => {});
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    return new Promise<{ code: number | null; err: string }>((r) => p.on('close', (code) => r({ code, err })));
  };
  const t0 = Date.now();
  assert.deepEqual(await run({ CLAUDE_CODE_SESSION_ATTENDED: '0', CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' }), { code: 0, err: '' });
  assert.deepEqual(await run({ SF_HOSTED: '1' }), { code: 0, err: '' });
  assert.ok(Date.now() - t0 < 2000);
  const w = run({ CLAUDE_CODE_SESSION_ATTENDED: '1' });
  await new Promise((r) => setTimeout(r, 300));
  T.deliver(KEY, msg('wake up natively'));
  const r = await w;
  assert.equal(r.code, 2);
  assert.match(r.err, /wake up natively/);
  assert.equal(T.hasMail(KEY), false);
  assert.deepEqual(outbox(), [{ session: 's1', events: [{ k: 'user', text: 'wake up natively' }] }]);
  // A background session (claude --bg) is unattended too, but stays open: woken the same way.
  await runHook('claude', 'stop', { session_id: NATIVE });
  outbox();
  const bg = run({ CLAUDE_CODE_SESSION_ATTENDED: '0', CLAUDE_CODE_ENTRYPOINT: 'cli' });
  await new Promise((r) => setTimeout(r, 300));
  T.deliver(KEY, msg('wake up in the background'));
  assert.match((await bg).err, /wake up in the background/);
  outbox();
  // Gone when the session closes.
  await runHook('claude', 'stop', { session_id: NATIVE });
  const w2 = run();
  await new Promise((r) => setTimeout(r, 300));
  await runHook('claude', 'end', { session_id: NATIVE });
  assert.equal((await w2).code, 0);
});

const nativeLook = (now: number) => execFileSync(native!, ['--look', process.env.SF_STATE_DIR!, String(now)], { encoding: 'utf8' }).trim() === 'yes';
test("the check looks for commands every minute while a terminal session with sf's hooks is open", { skip: !native && 'not built; npm run native' }, () => {
  const look = nativeLook;
  reset();
  const now = Date.now();
  const at = (f: string, ms: number) => {
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, '{}');
    utimesSync(f, ms / 1000, ms / 1000);
  };
  const state = process.env.SF_STATE_DIR!;
  assert.equal(look(now), false, 'nothing open');
  at(path.join(state, 'terminals', KEY), now - 11 * 60_000);
  assert.equal(look(now), false, 'not lately');
  at(path.join(state, 'terminals', KEY), now - 60_000);
  assert.equal(look(now), true, 'hooks ran a minute ago');
  at(path.join(state, 'inbox', KEY), now - 3600_000);
  at(path.join(state, 'terminals', KEY), now - 11 * 60_000);
  assert.equal(look(now), true, 'left behind by a crash, with a message waiting');
  rmSync(path.join(state, 'inbox', KEY));
  at(path.join(state, 'terminals', `${KEY}.waiter`), now);
  assert.equal(look(now), false, 'only session files count');
  rmSync(path.join(state, 'terminals', KEY));
  const codex = 'codex-0b7c1a52-1111-4222-8333-444455556666'; // heard of only when it does something
  at(path.join(state, 'terminals', codex), now - 3600_000);
  at(path.join(state, 'inbox', codex), now - 3600_000);
  assert.equal(look(now), false, 'a message for a session still open waits for its hooks');
  rmSync(path.join(state, 'terminals', codex));
  assert.equal(look(now), true, 'its session closed: resume it');
  rmSync(path.join(state, 'inbox', codex));
  at(path.join(state, 'inbox', 'start-abc123'), now);
  assert.equal(look(now), false, "a background session's first message waits for its own prompt hook");
  at(path.join(state, 'inbox', 'start-abc123'), now - 3 * 60_000);
  assert.equal(look(now), true, 'never read: its sender has to hear');
  rmSync(path.join(state, 'inbox', 'start-abc123'));
  at(path.join(state, 'outbox', `${KEY}.1-2-x.json.tmp`), now);
  assert.equal(look(now), false, 'half written');
  at(path.join(state, 'outbox', `${KEY}.1-2-x.json`), now);
  assert.equal(look(now), true, 'a reply to pass on');
  rmSync(path.join(state, 'outbox', `${KEY}.1-2-x.json`));
  assert.equal(look(now), false);
  at(path.join(state, 'held.json'), now);
  assert.equal(look(now), true, 'messages held for someone attached when sf ended');
  rmSync(path.join(state, 'held.json'));
});
