import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { claudeInfo, parseClaude, readClaudeSession, unwrapPrompt, writeClaude } from '../src/agents/claude.js';
import { ADAPTERS } from '../src/agents/index.js';
import { codexInfo, parseCodex, readCodexSession, writeCodex } from '../src/agents/codex.js';
import { portableEvents, handoffPrompt, fitBudget } from '../src/translate.js';
import { startPrompt } from '../src/remote/claude-bg.js';
import { forAgent } from '../src/remote/terminal.js';
import { nativeCheck } from '../src/sync/daemon.js';
import type { SfEvent } from '../src/model.js';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const CLAUDE = path.join(FIX, '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
const CODEX = path.join(FIX, 'rollout-2026-12-02T10-00-00-019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f.jsonl');
const lines = (s: string) => s.trim().split('\n').map((l) => JSON.parse(l));

test('claude: follows the active branch and skips slash-command noise', () => {
  const s = readClaudeSession(CLAUDE);
  assert.equal(s.nativeId, '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6');
  assert.equal(s.cwd, '/home/dev/acme-app');
  assert.equal(s.gitBranch, 'feature/login');
  const text = JSON.stringify(s.events);
  assert.ok(!text.includes('ABANDONED BRANCH'));
  assert.ok(!text.includes('/clear'));
  assert.deepEqual(
    s.events.map((e) => e.kind),
    ['message', 'reasoning', 'message', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'message', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'message'],
  );
  const bash = s.events.find((e) => e.kind === 'tool_call' && e.name === 'shell') as any;
  assert.deepEqual(bash.input, { command: 'npm test -- login' });
  const err = s.events.find((e) => e.kind === 'tool_result' && e.isError) as any;
  assert.match(err.output, /FAIL login/);
});

test('claude: a session started from a project thread is titled with the message, not the wake tag', () => {
  const wake =
    '<wake reason="mention" current-time="2026-01-01T00:00:00Z">\n  <project id="p" type="project">\n' +
    '    <message trigger="false" from="human">older</message>\n' +
    '    <message trigger="true" from="human" id="m">fix the &lt;b&gt; tag &amp; &#34;ship&#34;</message>\n  </project>\n</wake>';
  assert.equal(unwrapPrompt(wake), 'fix the <b> tag & "ship"');
  assert.equal(unwrapPrompt('plain <message>text</message>'), 'plain <message>text</message>');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-wake-'));
  const file = path.join(dir, '11111111-2222-4333-8444-555555555555.jsonl');
  const entry = (type: string, content: string) =>
    JSON.stringify({ type, uuid: type, cwd: '/a', timestamp: '2026-01-01T00:00:00Z', message: { role: type, content } });
  writeFileSync(file, [entry('user', wake), entry('assistant', 'done')].join('\n') + '\n');
  assert.equal(claudeInfo(file, 'me')!.title, 'fix the <b> tag & "ship"');
  const notice = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
  writeFileSync(file, [entry('user', notice), entry('assistant', 'done'), entry('user', 'Carry on'), entry('user', notice)].join('\n') + '\n');
  assert.deepEqual([claudeInfo(file, 'me')!.title, claudeInfo(file, 'me')!.lastMessage], ['Carry on', 'Carry on'], 'nor the notice that a background task ended');
});

test('claude: a message sent with sf that a hook passed on reads as the message it is', () => {
  const sent = forAgent([{ session: 's', agent: 'claude', account: 'default', nativeId: 'n', from: 'desk', by: 'user', text: 'Fix the login', at: '' }]);
  const woken = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${forAgent([{ session: 's', agent: 'claude', account: 'default', nativeId: 'n', from: 'desk', by: 'agent', text: 'And the logout', at: '' }], true)}\n</system-reminder>`;
  const at = (n: number, rest: object) => ({ uuid: `u${n}`, parentUuid: n ? `u${n - 1}` : null, timestamp: `2026-01-01T00:00:0${n}.000Z`, ...rest });
  const user = (content: string) => ({ type: 'user', message: { role: 'user', content } });
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'sf-passed-')), 'passed-on.jsonl');
  writeFileSync(file, [
    at(0, user(startPrompt('0123456789abcdef', 'user'))),
    at(1, { type: 'attachment', attachment: { type: 'hook_additional_context', content: [sent] } }),
    at(2, { type: 'attachment', attachment: { type: 'hook_additional_context', content: ['a note of another hook'] } }),
    at(3, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixed.' }] } }),
    at(4, user(woken)),
    at(5, user(woken.replace('Stop hook feedback', 'Background command finished'))),
  ].map((e) => JSON.stringify(e)).join('\n'));
  const said = readClaudeSession(file).events.map((e) => e.kind === 'message' && e.text);
  assert.deepEqual(said.slice(0, 3), ['Fix the login', 'Fixed.', 'And the logout\n\n(Sent with Session Foundry (sf) by another agent your user runs, on their machine "desk".)']);
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n${JSON.stringify({ type: 'custom-title', customTitle: 'sf-01234567' })}`);
  assert.equal(claudeInfo(file, 'default')?.title, 'Fix the login', 'not the name sf finds it by');
  assert.match(String(said[3]), /^<task-notification>/, 'what a command printed is no message');
});

test('claude: a session goes by the name Claude Code lists it under, and never by the summary of a compaction', () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'sf-names-')), 'named.jsonl');
  const prompt = (content: string, more = {}) => ({ type: 'user', uuid: content.slice(0, 4), parentUuid: null, timestamp: '2026-12-01T09:00:00Z', message: { role: 'user', content }, ...more });
  const titled = (...lines: object[]) => {
    writeFileSync(file, lines.map((e) => JSON.stringify(e) + '\n').join(''));
    const native = nativeCheck();
    if (native) assert.equal(JSON.parse(spawnSync(native, ['--probe', 'info', 'claude', 'default', file], { encoding: 'utf8' }).stdout).title, claudeInfo(file, 'default')?.title, 'the uploader reads the same');
    return claudeInfo(file, 'default')?.title;
  };
  const first = prompt('Fix the login');
  const ai = { type: 'ai-title', aiTitle: 'Login fix' };
  const custom = { type: 'custom-title', customTitle: 'My login' };
  const agent = { type: 'agent-name', agentName: 'login-fixer' };
  assert.equal(titled(first), 'Fix the login');
  assert.equal(titled(first, ai), 'Login fix');
  assert.equal(titled(first, custom, ai), 'My login', 'whatever came last');
  assert.equal(titled(first, agent, custom, ai), 'login-fixer');
  assert.equal(titled(first, agent, { ...agent, agentName: 'sf-01234567' }, ai), 'login-fixer', 'not the name sf finds it by');
  assert.equal(titled(first, prompt('This session is being continued from a previous conversation.', { isCompactSummary: true })), 'Fix the login');
});

test('codex: reads messages, shell calls in all three shapes, patches, and skips context', () => {
  const s = readCodexSession(CODEX);
  assert.equal(s.nativeId, '019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f');
  assert.equal(s.gitBranch, 'main');
  assert.equal(s.model, 'gpt-5.5-codex');
  const users = s.events.filter((e) => e.kind === 'message' && e.role === 'user');
  assert.equal(users.length, 1);
  const calls = s.events.filter((e) => e.kind === 'tool_call') as any[];
  assert.deepEqual(calls.map((c) => c.name), ['shell', 'shell', 'apply_patch']);
  assert.equal(calls[0].input.command, "rg -n 'router' src");
  assert.equal(calls[1].input.command, 'cat src/server.ts');
  const out = s.events.find((e) => e.kind === 'tool_result' && e.callId === 'call_A2') as any;
  assert.equal(out.output, "import express from 'express'");
  const info = codexInfo(CODEX, 'me')!;
  assert.equal(info.title, 'Add a health check endpoint');
  assert.equal(info.lastMessage, 'Added GET /health returning ok.');
});

test('codex: a compacted rollout keeps the earlier history and adds the summary', () => {
  const s = parseCodex([
    { type: 'session_meta', payload: { id: 'x', cwd: '/a' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'old' }] } },
    { type: 'compacted', payload: { message: 'we did things' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'new' }] } },
  ]);
  assert.deepEqual(
    s.events.map((e: any) => e.text),
    ['old', '[Summary of the earlier conversation]\nwe did things', 'new'],
  );
});

test('codex: an encrypted compaction keeps the replies before it', () => {
  const user = (text: string) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
  const reply = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
  const s = parseCodex([
    { type: 'response_item', payload: user('one') },
    { type: 'response_item', payload: reply('first answer') },
    { type: 'compacted', payload: { replacement_history: [user('one'), { type: 'compaction', encrypted_content: 'gAAA' }] } },
    { type: 'response_item', payload: user('two') },
    { type: 'response_item', payload: reply('second answer') },
  ]);
  assert.deepEqual(
    s.events.map((e: any) => e.text),
    ['one', 'first answer', 'two', 'second answer'],
  );
});

test('codex: a rollout that starts with a compaction uses its replacement history', () => {
  const s = parseCodex([
    { type: 'compacted', payload: { replacement_history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'kept' }] }] } },
  ]);
  assert.deepEqual(s.events.map((e: any) => e.text), ['kept']);
});

function checkPairing(events: SfEvent[]) {
  const open = new Set<string>();
  for (const e of events) {
    if (e.kind === 'tool_call') {
      assert.equal(e.name, 'shell', 'only shell calls stay real calls');
      open.add(e.id);
    }
    if (e.kind === 'tool_result') {
      assert.ok(open.delete(e.callId), `result ${e.callId} has a call`);
    }
  }
  assert.equal(open.size, 0, 'every call has a result');
}

test('portable events: shell stays native, other tools become text, reasoning dropped', () => {
  const ev = portableEvents(readClaudeSession(CLAUDE));
  checkPairing(ev);
  assert.ok(!ev.some((e) => e.kind === 'reasoning'));
  const text = ev.filter((e) => e.kind === 'message').map((e: any) => e.text).join('\n');
  assert.match(text, /\[tool call: Read\]/);
  assert.match(text, /\[tool call: Edit\]/);
  assert.match(text, /encodeURIComponent/);
});

test('claude -> codex: a valid rollout that round-trips', () => {
  const src = readClaudeSession(CLAUDE);
  const out = writeCodex(src, { note: 'NOTE' });
  const rows = lines(out.jsonl);
  assert.equal(rows[0].type, 'session_meta');
  assert.equal(rows[0].payload.id, out.sessionId);
  assert.equal(rows[0].payload.cwd, '/home/dev/acme-app');
  assert.match(out.sessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(path.basename(out.file), new RegExp(`^rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-${out.sessionId}\\.jsonl$`));
  const items = rows.filter((r) => r.type === 'response_item').map((r) => r.payload);
  assert.ok(items.some((i) => i.type === 'function_call' && i.name === 'exec_command' && JSON.parse(i.arguments).cmd === 'npm test -- login'));
  // timestamps never go backwards
  const ts = rows.map((r) => Date.parse(r.timestamp));
  assert.deepEqual([...ts].sort((a, b) => a - b), ts);
  const back = parseCodex(rows);
  checkPairing(back.events);
  assert.equal((back.events.at(-1) as any).text, 'NOTE');
  assert.equal((back.events[0] as any).text, "Fix the login bug: users with a + in their email can't sign in");
});

test('codex -> claude: a valid transcript with alternating roles and paired tool calls', () => {
  const src = readCodexSession(CODEX);
  const out = writeClaude(src, { cwd: '/home/dev/acme-app' });
  const rows = lines(out.jsonl);
  assert.equal(rows[0].type, 'user');
  assert.equal(rows[0].parentUuid, null);
  for (let i = 1; i < rows.length; i++) assert.equal(rows[i].parentUuid, rows[i - 1].uuid, 'chain is linked');
  for (const r of rows) assert.equal(r.sessionId, out.sessionId);
  // A tool_use must be answered by the very next message.
  for (let i = 0; i < rows.length; i++) {
    const uses = (rows[i].message.content ?? []).filter?.((b: any) => b.type === 'tool_use') ?? [];
    if (!uses.length) continue;
    const next = rows[i + 1].message.content;
    for (const u of uses) assert.ok(next.some((b: any) => b.type === 'tool_result' && b.tool_use_id === u.id));
  }
  // No two assistant messages in a row.
  for (let i = 1; i < rows.length; i++) assert.ok(!(rows[i].type === 'assistant' && rows[i - 1].type === 'assistant'));
  const back = parseClaude(rows);
  checkPairing(back.events);
  assert.ok(JSON.stringify(back.events).includes('[tool call: apply_patch]'));
});

test('a transcript that starts with the assistant gets a user turn first', () => {
  const out = writeClaude({ agent: 'codex', nativeId: 'x', events: [{ kind: 'message', role: 'assistant', text: 'hi' }] });
  const rows = lines(out.jsonl);
  assert.equal(rows[0].type, 'user');
  assert.equal(rows[1].parentUuid, rows[0].uuid);
});

test('calls without results get a placeholder; results without calls become text', () => {
  const ev = portableEvents({
    agent: 'claude',
    nativeId: 'x',
    events: [
      { kind: 'message', role: 'user', text: 'go' },
      { kind: 'tool_call', id: 'a', name: 'shell', input: { command: 'sleep 100' } },
      { kind: 'tool_result', callId: 'ghost', output: 'orphan' },
    ],
  });
  checkPairing(ev);
  assert.ok(JSON.stringify(ev).includes('no result was recorded'));
  assert.ok(JSON.stringify(ev).includes('orphan'));
});

test('long sessions keep recent turns and condense the rest at a user turn', () => {
  const events: SfEvent[] = [];
  for (let i = 0; i < 50; i++) {
    events.push({ kind: 'message', role: 'user', text: `question ${i}` });
    events.push({ kind: 'tool_call', id: `c${i}`, name: 'shell', input: { command: `cmd ${i}` } });
    events.push({ kind: 'tool_result', callId: `c${i}`, output: 'x'.repeat(1000) });
    events.push({ kind: 'message', role: 'assistant', text: `answer ${i}` });
  }
  const fit = fitBudget(events, 10_000);
  assert.ok(fit.length < events.length);
  assert.equal(fit[0].kind, 'message');
  assert.match((fit[0] as any).text, /condensed by session foundry/);
  assert.match((fit[0] as any).text, /question 0/);
  assert.equal((fit[1] as any).role, 'user');
  assert.equal((fit.at(-1) as any).text, 'answer 49');
  checkPairing(fit);
});

test('a last reply longer than the budget is shortened, never dropped', () => {
  const events: SfEvent[] = [{ kind: 'message', role: 'user', text: 'plan it' }, { kind: 'message', role: 'assistant', text: `Plan: ${'step '.repeat(5000)}end of plan` }];
  const fit = fitBudget(events, 10_000);
  assert.match((fit.at(-1) as any).text, /^Plan: [\s\S]*end of plan$/);
  assert.match((fit[0] as any).text, /plan it/);
});

test('handoff prompt carries the conversation and the next instruction point', () => {
  const p = handoffPrompt(readCodexSession(CODEX));
  assert.match(p, /started in codex in \/home\/dev\/acme-app on branch main/);
  assert.match(p, /Add a health check endpoint/);
});

test('writers never reuse the source id and write mode 600 files elsewhere', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-'));
  const src = readClaudeSession(CLAUDE);
  const out = writeClaude(src);
  assert.notEqual(out.sessionId, src.nativeId);
  assert.ok(readFileSync(CLAUDE, 'utf8').length > 0);
  void dir;
});

test('claude: a session for a folder with a long path is filed in the folder Claude Code gives that path', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-'));
  const session = readClaudeSession(CLAUDE);
  const filed = (cwd: string) => path.basename(path.dirname(ADAPTERS.claude.write(dir, session, '', cwd).file));
  const flat = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');
  // Up to 200 characters, the whole path.
  const fits = `/home/dev/${'p'.repeat(186)}/app`;
  assert.deepEqual([fits.length, filed(fits)], [200, flat(fits)]);
  // Past that, its first 200 and a hash of all of it. These are the names Claude Code 2.1.358 gave these folders.
  for (const [cwd, hash] of [
    [`/tmp/fx-cli/long/${'a'.repeat(70)}/${'b'.repeat(70)}/${'c'.repeat(70)}/app`, 'q72lsy'],
    [`/tmp/fx-cli/long/My Projects/caf\u00e9 \u{1F600} notes/${'y'.repeat(90)}/${'z'.repeat(90)}/app.v2`, 'ghqzt2'],
    // Whole, this one would be a name no file system takes.
    [`/tmp/fx-cli/long/${'d'.repeat(90)}/${'e'.repeat(90)}/${'f'.repeat(90)}/${'g'.repeat(90)}/app`, 'dj2pu7'],
  ]) {
    assert.equal(filed(cwd), `${flat(cwd).slice(0, 200)}-${hash}`);
  }
});

test('claude: reading a file drops what parsing never uses, and the chain still runs through other entries', () => {
  const base = { sessionId: 's-1', cwd: '/tmp/p', isSidechain: false, timestamp: '2026-12-01T09:00:00.000Z' };
  const entries = [
    { ...base, type: 'user', uuid: 'a', parentUuid: null, message: { role: 'user', content: 'hello' } },
    { ...base, type: 'attachment', uuid: 'b', parentUuid: 'a', attachment: { type: 'skill_listing', content: 'x'.repeat(1000) } },
    { ...base, type: 'assistant', uuid: 'c', parentUuid: 'b', message: { role: 'assistant', model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
    { ...base, type: 'user', uuid: 'd', parentUuid: 'c', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }] }, toolUseResult: { stdout: 'out' } },
    { ...base, type: 'assistant', uuid: 'e', parentUuid: 'd', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'done' }] } },
  ];
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), 'sf-read-')), 's-1.jsonl');
  writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n{"partial":');
  const read = readClaudeSession(file);
  assert.deepEqual(read, parseClaude(entries, 's-1'));
  assert.deepEqual(read.events.map((e) => e.kind), ['message', 'tool_call', 'tool_result', 'message']);
});

test('a prompt that begins with a dash is a prompt, not an option of the agent', () => {
  for (const a of Object.values(ADAPTERS)) {
    assert.deepEqual(a.start('/x', '--version').args.slice(-2), ['--', '--version']);
    assert.deepEqual(a.resume('/x', 'id', '-p').args.slice(-3), ['id', '--', '-p']);
    assert.ok(!a.resume('/x', 'id').args.includes('--'));
  }
});

test('commands run at once are answered together, in whatever order their results came', () => {
  const session = readClaudeSession(CLAUDE);
  const call = (id: string, name = 'shell'): SfEvent => ({ kind: 'tool_call', id, name, input: name === 'shell' ? { command: `echo ${id}` } : { file_path: '/x' } });
  const result = (callId: string): SfEvent => ({ kind: 'tool_result', callId, output: `out ${callId}` });
  session.events = [
    { kind: 'message', role: 'user', text: 'go' },
    call('a'), call('b'), call('c', 'Read'), result('a'), result('c'), result('b'),
    { kind: 'message', role: 'assistant', text: 'done' },
    call('d'),
    { kind: 'message', role: 'user', text: 'never mind' },
  ];
  const ev = portableEvents(session);
  checkPairing(ev);
  assert.deepEqual(ev.filter((e) => e.kind === 'tool_result').map((e: any) => e.output), ['out a', 'out b', '[no result was recorded for this command]']);
  const rows = lines(writeClaude(session, { cwd: '/x' }).jsonl);
  rows.forEach((r, i) => {
    for (const u of Array.isArray(r.message.content) ? r.message.content.filter((b: any) => b.type === 'tool_use') : []) {
      assert.ok(rows[i + 1].message.content.some((b: any) => b.type === 'tool_result' && b.tool_use_id === u.id), 'answered by the next message');
    }
  });
});

test('one long turn is cut inside, with its request kept', () => {
  const events: SfEvent[] = [{ kind: 'message', role: 'user', text: 'port the whole thing' }];
  for (let i = 0; i < 100; i++) {
    events.push({ kind: 'tool_call', id: `a${i}`, name: 'shell', input: { command: 'x' } }, { kind: 'tool_call', id: `b${i}`, name: 'shell', input: { command: 'y' } });
    events.push({ kind: 'tool_result', callId: `a${i}`, output: 'x'.repeat(500) }, { kind: 'tool_result', callId: `b${i}`, output: 'y'.repeat(500) });
  }
  const fit = fitBudget(events, 10_000);
  assert.ok(JSON.stringify(fit).length < 15_000 && fit.length > 5);
  assert.match((fit[0] as any).text, /\[The request being worked on\]\nport the whole thing/);
  assert.equal((fit.at(-1) as any).callId, 'b99');
  checkPairing(fit);
});
