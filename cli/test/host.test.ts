import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fakeBin } from './fake-bin.js';

// How a hosted session handles several requests at once: parallel
// tool calls each ask for approval, and every one must be shown and answered.
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-host-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
mkdirSync(process.env.SF_HOME_OVERRIDE, { recursive: true });

const { ClaudeHost, CodexHost } = await import('../src/remote/host.js');
type LiveEvent = import('../src/remote/protocol.js').LiveEvent;
type HostState = import('../src/remote/host.js').HostState;

const SINK = fakeBin('fake-sink.mjs');
let n = 0;

function host(kind: 'claude' | 'codex', resumedCommands?: string[]) {
  const sink = path.join(tmp, `sink-${++n}.jsonl`);
  process.env.FAKE_SINK = sink;
  const events: LiveEvent[] = [];
  const states: HostState[] = [];
  const o = { agent: kind, resumedCommands, dir: path.join(tmp, kind), nativeId: 'thread-1', binary: SINK, onEvent: (ev: LiveEvent) => events.push(ev), onState: (s: HostState) => states.push(s) };
  const h = kind === 'claude' ? new ClaudeHost(o) : new CodexHost(o);
  h.start();
  // The agent's side of the conversation, fed in as if it came from its stdout.
  const agent = (j: unknown) => (h as any).onLine(j);
  const sent = async (count: number): Promise<any[]> => {
    for (let i = 0; i < 200; i++) {
      const lines = existsSync(sink) ? readFileSync(sink, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
      if (lines.length >= count) return lines;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.fail(`sf sent fewer than ${count} lines`);
  };
  return { h, agent, events, states, sent };
}

const canUse = (id: string, command: string) => ({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command }, permission_suggestions: [] } });
const waits = (events: LiveEvent[]) => events.filter((e) => e.k === 'waiting').map((e) => (e as any).request);

test('claude: two parallel approvals are shown one after the other, and both answered', async () => {
  const { h, agent, events, sent } = host('claude');
  try {
    agent(canUse('a', 'ls /etc'));
    agent(canUse('b', 'ls /usr'));
    assert.equal(h.pending?.request, 'a', 'the first stays shown');
    assert.deepEqual(waits(events), ['a'], 'the second waits its turn');
    assert.equal(h.state, 'waiting');

    h.answer('a', 'allow');
    assert.equal(h.state, 'waiting', 'still waiting, on the second');
    assert.equal(h.pending?.request, 'b');
    assert.deepEqual(waits(events), ['a', 'b']);
    assert.deepEqual(events.slice(-2).map((e) => e.k), ['answered', 'waiting'], 'answered, then the next shows');

    h.answer('b', 'deny', 'no');
    assert.equal(h.state, 'running');
    assert.equal(h.pending, undefined);
    const answers = (await sent(3)).filter((l) => l.type === 'control_response').map((l) => [l.response.request_id, l.response.response.behavior]);
    assert.deepEqual(answers, [['a', 'allow'], ['b', 'deny']]);
  } finally {
    h.close();
  }
});

test('claude: a cancelled request makes way for the next, and a cancelled queued one is never shown', async () => {
  const { h, agent, events } = host('claude');
  try {
    agent(canUse('a', 'one'));
    agent(canUse('b', 'two'));
    agent(canUse('c', 'three'));
    agent({ type: 'control_cancel_request', request_id: 'a' });
    assert.equal(h.pending?.request, 'b');
    assert.equal(h.state, 'waiting');
    agent({ type: 'control_cancel_request', request_id: 'c' });
    assert.equal(h.pending?.request, 'b', 'cancelling a queued one changes nothing shown');
    assert.deepEqual(events.flatMap((ev) => ev.k === 'answered' ? [ev.request] : []), ['a']);
    h.answer('b', 'allow');
    assert.equal(h.state, 'running');
    assert.deepEqual(waits(events), ['a', 'b']);
    assert.throws(() => h.answer('c', 'allow'), /no longer waiting/);
  } finally {
    h.close();
  }
});

test('claude: the end of the turn clears every request; an interrupt refuses them all', async () => {
  const { h, agent, sent } = host('claude');
  try {
    agent(canUse('a', 'one'));
    agent(canUse('b', 'two'));
    agent({ type: 'result', subtype: 'success', is_error: false, result: '' });
    assert.equal(h.state, 'idle');
    assert.equal(h.pending, undefined);
    // Nothing left over from that turn shows later.
    agent(canUse('c', 'three'));
    h.answer('c', 'allow');
    assert.equal(h.state, 'running');

    agent(canUse('d', 'four'));
    agent(canUse('e', 'five'));
    h.interrupt('stop that');
    assert.equal(h.pending, undefined);
    const refused = (await sent(4)).filter((l) => l.type === 'control_response' && l.response.response.interrupt).map((l) => l.response.request_id);
    assert.deepEqual(refused, ['d', 'e'], 'both parallel calls refused, so Claude waits on neither');
  } finally {
    h.close();
  }
});

test('claude: a turn that left a command running is not done, and the turn after it is', async () => {
  const { h, agent, events, states } = host('claude');
  try {
    const result = { type: 'result', subtype: 'success', is_error: false, result: '' };
    h.send('build it');
    agent({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'long build' }] });
    agent(result);
    assert.equal(h.background, 'long build');
    assert.deepEqual(events.at(-1), { k: 'background', text: 'long build' });
    // It ends, and Claude goes on although nobody sent anything.
    agent({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    agent({ type: 'assistant', message: { content: [{ type: 'text', text: 'built' }] } });
    agent(result);
    assert.equal(h.background, undefined);
    assert.deepEqual(events.slice(-2), [{ k: 'text', text: 'built' }, { k: 'done' }]);
    assert.deepEqual(states, ['running', 'idle', 'running', 'idle']);
  } finally {
    h.close();
  }
});

test('claude: a control request sf does not handle is refused, never left waiting', async () => {
  const { h, agent, sent } = host('claude');
  try {
    agent({ type: 'control_request', request_id: 'x', request: { subtype: 'hook_callback', callback_id: 'h1' } });
    const r = (await sent(2)).find((l) => l.response?.request_id === 'x');
    assert.equal(r.response.subtype, 'error');
    assert.equal(h.pending, undefined);
  } finally {
    h.close();
  }
});

test('codex: parallel approvals queue, one Codex resolves itself shows the next, and an interrupt declines all', async () => {
  const { h, agent, events, sent } = host('codex');
  try {
    const ask = (id: number) => ({ jsonrpc: '2.0', id, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', command: `cmd ${id}` } });
    agent({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 't1' } } });
    agent(ask(1));
    agent(ask(2));
    agent(ask(3));
    const first = h.pending!.request;
    assert.deepEqual(waits(events), [first]);
    h.answer(first, 'allow');
    assert.equal(h.pending?.text, 'shell: cmd 2');
    assert.equal(h.state, 'waiting');
    // Codex settled r2 itself: the user isn't left looking at it.
    agent({ method: 'serverRequest/resolved', params: { threadId: 'thread-1', requestId: 2 } });
    assert.equal(h.pending?.text, 'shell: cmd 3');
    agent(ask(4));
    h.interrupt('change of plan');
    assert.equal(h.pending, undefined);
    assert.equal(new Set(waits(events)).size, 3, 'declining for the interrupt shows nothing new');
    const replies = (await sent(4)).filter((l) => l.result?.decision).map((l) => [l.id, l.result.decision]);
    assert.deepEqual(replies.sort(), [[1, 'accept'], [3, 'decline'], [4, 'decline']]);
  } finally {
    h.close();
  }
});

test('codex: a turn that fails during restart reports failure and releases the next send', async () => {
  const { h, agent, events, sent } = host('codex', ['previous']);
  try {
    h.send('try again', 'try again', ['next']);
    const [init] = await sent(1);
    agent({ id: init.id, result: {} });
    const resume = (await sent(3))[2];
    assert.equal(resume.method, 'thread/resume');
    agent({ id: resume.id, result: { thread: { status: { type: 'systemError' } } } });
    await h.opened();
    assert.deepEqual(events.map((e) => [e.k, e.commands]), [['error', ['previous']], ['user', ['next']]]);
    const next = (await sent(4))[3];
    assert.equal(next.method, 'turn/start');
    assert.equal(next.params.input[0].text, 'try again');
  } finally {
    h.close();
  }
});

test('codex: a turn followed again after a restart can be stopped', async () => {
  const { h, agent, sent } = host('codex', ['previous']);
  try {
    const [init] = await sent(1);
    agent({ id: init.id, result: {} });
    agent({ id: (await sent(3))[2].id, result: { thread: { status: { type: 'active' } } } });
    await h.opened();
    const stopped = h.stop();
    const ask = (await sent(4))[3];
    assert.equal(ask.method, 'thread/turns/list');
    agent({ id: ask.id, result: { data: [{ id: 't7', status: 'inProgress' }] } });
    const stop = (await sent(5))[4];
    assert.deepEqual([stop.method, stop.params.turnId], ['turn/interrupt', 't7']);
    agent({ id: stop.id, result: {} });
    await stopped;
  } finally {
    h.close();
  }
});

test('codex: a late answer cannot approve a reused RPC id', () => {
  const { h, agent } = host('codex');
  try {
    const ask = (command: string) => agent({ id: 1, method: 'item/commandExecution/requestApproval', params: { command } });
    ask('first');
    const old = h.pending!.request;
    agent({ method: 'serverRequest/resolved', params: { requestId: 1 } });
    ask('second');
    assert.throws(() => h.answer(old, 'allow'), /no longer waiting/);
    assert.equal(h.pending?.text, 'shell: second');
  } finally {
    h.close();
  }
});

test('a tracked message waits behind an approval and gets its own turn', () => {
  const { h, agent, events } = host('claude');
  try {
    h.send('first', 'first', ['one']);
    agent(canUse('a', 'ls'));
    h.send('second', 'second', ['two']);
    h.answer('a', 'allow');
    agent({ type: 'result' });
    agent({ type: 'result' });
    assert.deepEqual(events.map((e) => [e.k, e.commands]), [
      ['user', ['one']], ['waiting', ['one']], ['answered', ['one']], ['done', ['one']],
      ['user', ['two']], ['done', ['two']],
    ]);
  } finally {
    h.close();
  }
});

test('a message sent while an approval waits leaves it waiting, and still the newest thing to answer', async () => {
  for (const kind of ['claude', 'codex'] as const) {
    const { h, agent, events, sent } = host(kind);
    try {
      if (kind === 'claude') agent(canUse('a', 'one'));
      else agent({ jsonrpc: '2.0', id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', command: 'one' } });
      const request = h.pending!.request;
      // An answer sf doesn't know is no answer: nothing goes to the agent, and the request still waits.
      assert.throws(() => h.answer(request, 'later' as 'allow'), /does not know that answer \(sf upgrade, there\)/, kind);
      assert.equal(h.pending?.request, request, kind);
      h.send('also, use the other folder');
      assert.equal(h.state, 'waiting', kind);
      assert.deepEqual(events.slice(-2).map((e) => e.k), ['user', 'waiting'], kind);
      assert.equal((events.at(-1) as any).request, request);
      h.answer(request, 'allow');
      assert.equal(h.state, 'running');
      const decided = (await sent(kind === 'claude' ? 3 : 2)).filter((l) => l.response?.response?.behavior || l.result?.decision);
      assert.equal(decided.length, 1, `${kind}: the agent heard one decision, the allow`);
    } finally {
      h.close();
    }
  }
});

test('a question is settled only by a message that may answer it; any other waits for the turn after it', async () => {
  for (const kind of ['claude', 'codex'] as const) {
    const { h, agent, events, sent } = host(kind);
    try {
      h.send('should we?', 'should we?', ['one']);
      const before = Date.now();
      if (kind === 'claude') {
        const input = { questions: [{ question: 'Force-push over main?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
        agent({ type: 'control_request', request_id: 'q', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input } });
      } else agent({ jsonrpc: '2.0', id: 9, method: 'item/tool/requestUserInput', params: { threadId: 'thread-1', questions: [{ id: 'q1', question: 'Force-push over main?' }] } });
      assert.equal(h.pending?.what, 'question', kind);
      assert.ok(h.asked >= before && h.asked <= Date.now(), `${kind}: when it asked is kept`);
      // Not an answer: the question still waits, and nothing is told to the agent.
      h.send('yes, go ahead (an agent wrote this)', 'yes, go ahead', ['two']);
      assert.equal(h.pending?.what, 'question', kind);
      assert.equal(h.state, 'waiting', kind);
      assert.ok(!events.some((e) => e.k === 'answered'), kind);
      // The answer.
      h.send('No', 'No', ['three'], true);
      assert.equal(h.pending, undefined, kind);
      assert.equal(h.state, 'running', kind);
      const said = (await sent(kind === 'claude' ? 3 : 2)).map((l) => l.response?.response?.updatedInput?.response ?? l.result?.answers?.q1?.answers?.[0]).filter((x) => x !== undefined);
      assert.deepEqual(said, ['No'], `${kind}: the agent heard one answer`);
      // The turn ends, and the other message gets its own.
      if (kind === 'claude') agent({ type: 'result' });
      else agent({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { status: 'completed' } } });
      const told = events.filter((e) => e.k === 'user').map((e) => [e.text, e.commands]);
      assert.deepEqual(told, [['should we?', ['one']], ['yes, go ahead', ['two']]], kind);
      assert.equal(h.state, 'running', kind);
    } finally {
      h.close();
    }
  }
});

test('codex: a patch to approve names its files and their changes, as the items before the request gave them', async () => {
  const { shortRequest } = await import('../src/util.js');
  const { h, agent } = host('codex');
  try {
    const changes = [
      { path: '/home/dev/app/notes.md', kind: { type: 'add' }, diff: 'First note\n' },
      { path: '/home/dev/app/a.ts', kind: { type: 'update', move_path: '/home/dev/app/b.ts' }, diff: '@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n' },
    ];
    // As Codex's app server sends them: the item with its files, then a request that names only the item.
    agent({ method: 'item/started', params: { threadId: 'thread-1', item: { type: 'fileChange', id: 'call_1', changes: changes.slice(0, 1), status: 'inProgress' } } });
    agent({ method: 'item/fileChange/patchUpdated', params: { threadId: 'thread-1', turnId: 't', itemId: 'call_1', changes } });
    agent({ jsonrpc: '2.0', id: 3, method: 'item/fileChange/requestApproval', params: { threadId: 'thread-1', turnId: 't', itemId: 'call_1', reason: 'outside the sandbox', grantRoot: '/home/dev' } });
    assert.equal(shortRequest(h.pending!.text), [
      'edit files (outside the sandbox)',
      '  asks to write under: /home/dev',
      '  add /home/dev/app/notes.md: First note',
      '  update /home/dev/app/a.ts -> /home/dev/app/b.ts: @@ -1 +1 @@ ⏎ -const a = 1; ⏎ +const a = 2;',
    ].join('\n'));
    h.answer(h.pending!.request, 'deny');
    // A patch whose item sf never saw (it began before sf followed the turn) still asks, without files.
    agent({ jsonrpc: '2.0', id: 4, method: 'item/fileChange/requestApproval', params: { threadId: 'thread-1', turnId: 't', itemId: 'call_9' } });
    assert.equal(shortRequest(h.pending!.text), 'edit files');
    h.answer(h.pending!.request, 'deny');
    // The next turn's patches are its own.
    agent({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { status: 'completed' } } });
    agent({ jsonrpc: '2.0', id: 5, method: 'item/fileChange/requestApproval', params: { threadId: 'thread-1', turnId: 'u', itemId: 'call_1' } });
    assert.equal(shortRequest(h.pending!.text), 'edit files');
    h.answer(h.pending!.request, 'deny');
    // A command that needs the network says where to.
    agent({ jsonrpc: '2.0', id: 6, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', command: 'npm install', reason: 'needs the network', networkApprovalContext: { host: 'registry.example.test', protocol: 'https' } } });
    assert.equal(shortRequest(h.pending!.text), 'shell: npm install (needs the network)\n  network access: https registry.example.test');
  } finally {
    h.close();
  }
});

test('claude: a tool to approve shows its whole input, whatever its fields are called', () => {
  const { h, agent } = host('claude');
  try {
    agent({ type: 'control_request', request_id: 'm', request: { subtype: 'can_use_tool', tool_name: 'mcp__db__run', input: { sql: 'drop table users', confirm: true } } });
    assert.equal(h.pending?.what, 'approval');
    assert.deepEqual(h.pending!.text.split('\n\x1e'), ['mcp__db__run', 'sql: drop table users', 'confirm: true']);
  } finally {
    h.close();
  }
});
