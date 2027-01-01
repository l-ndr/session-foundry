// A stand-in for the Anthropic Messages and OpenAI Responses APIs, so the
// end-to-end test can run the real claude and codex CLIs without accounts.
// It records every request body to $LOG and answers with a fixed reply.
// A request whose newest user message says DROP_MESSAGE appends what
// $LOG.drop asks for ({ file, line }) to a file, once: a message arriving
// while the agent works, for the terminal checks. One that says SLOW_MODEL
// is answered only after 60 s, so a turn can be interrupted while it thinks.
// RUN_TOOL asks for one shell call; RUN_TWO_TOOLS for two in parallel, each
// needing its own approval; RUN_BACKGROUND for one left running; START_SUBAGENT has Codex start a subagent; ASK_ME has Claude ask a question. RUN_PLAN has the agent write a plan of
// three steps, finish the first and start the second (what sf reports as progress).
import fs from 'node:fs';
import http from 'node:http';

const LOG = process.env.LOG;
let n = 0;

/** What the model asks for at each step after RUN_PLAN: the agents' own plan tools. */
const PLAN = ['read the form', 'write the tests', 'run them'];
const CLAUDE_PLAN = [
  PLAN.map((subject) => ['TaskCreate', { subject, description: subject, activeForm: subject }]),
  [['TaskUpdate', { taskId: '1', status: 'completed' }], ['TaskUpdate', { taskId: '2', status: 'in_progress' }]],
];
const CODEX_PLAN = [{ plan: PLAN.map((step, i) => ({ step, status: ['completed', 'in_progress', 'pending'][i] })) }];
/** How many of those steps were answered since the message that asked for the plan; -1 when none did. */
function planStep(items, isAnswer) {
  const from = items.map((i) => JSON.stringify(i).includes('RUN_PLAN')).lastIndexOf(true);
  return from < 0 ? -1 : items.slice(from + 1).filter(isAnswer).length;
}

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch {}
    // Only the newest block: Claude puts a message sent after an interrupt in the same user message as the one interrupted.
    const lastUser = (parsed?.messages ?? []).filter((m) => m.role === 'user').at(-1)?.content;
    const newest = Array.isArray(lastUser) ? lastUser.at(-1) : lastUser ?? (parsed?.input ?? []).at(-1);
    const text = JSON.stringify(newest ?? '');
    // Keep a real turn in flight until the test has shut sf down.
    if (LOG && text.includes('FINISH_WHILE_AWAY')) {
      fs.writeFileSync(`${LOG}.waiting`, '');
      while (fs.existsSync(`${LOG}.waiting`) && !res.destroyed) await new Promise((r) => setTimeout(r, 50));
    }
    const slow = text.includes('SLOW_MODEL');
    setTimeout(() => answer(req, res, body), slow ? 60_000 : 0);
  });
});

function claudeCalls(id, model, calls) {
  return [
    ['message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ...calls.flatMap(([name, input], i) => [
      ['content_block_start', { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: `toolu_${n}_${i}`, name, input: {} } }],
      ['content_block_delta', { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
      ['content_block_stop', { type: 'content_block_stop', index: i }],
    ]),
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
}

function answer(req, res, body) {
  {
    n++;
    let j = null;
    try { j = JSON.parse(body); } catch {}
    if (LOG) fs.appendFileSync(LOG, JSON.stringify({ url: req.url, body: j }) + '\n');
    const newest = JSON.stringify((j?.messages ?? []).filter((m) => m.role === 'user').at(-1) ?? (j?.input ?? []).at(-1) ?? '');
    if (LOG && newest.includes('DROP_MESSAGE') && fs.existsSync(`${LOG}.drop`)) {
      const d = JSON.parse(fs.readFileSync(`${LOG}.drop`, 'utf8'));
      fs.rmSync(`${LOG}.drop`);
      fs.mkdirSync(d.dir, { recursive: true });
      fs.appendFileSync(d.file, d.line);
    }
    if (req.url.includes('/responses')) {
      const id = `resp_${n}`;
      // A request whose newest input asks for RUN_TOOL gets a shell call back, to test approvals.
      const last = (j?.input ?? []).at(-1);
      const asked = JSON.stringify(last ?? '');
      const tool = /RUN_(TWO_)?TOOLS?/.test(asked) && last?.type !== 'function_call_output';
      const call = (k, file) => ({ type: 'function_call', id: `fc_${n}_${k}`, call_id: `call_${n}_${k}`, name: 'exec_command', arguments: JSON.stringify({ cmd: `touch ${file}`, sandbox_permissions: 'require_escalated', justification: 'make a file' }), status: 'completed' });
      const plan = CODEX_PLAN[planStep(j?.input ?? [], (i) => i.type === 'function_call_output')];
      // The tool that starts a subagent is in a group of its own, whose name depends on the version.
      const group = (j?.tools ?? []).find((t) => t.type === 'namespace' && t.tools?.some((x) => x.name === 'spawn_agent'));
      const items = last?.role === 'user' && asked.includes('START_SUBAGENT') && group
        ? [{ type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, namespace: group.name, name: 'spawn_agent',
          arguments: JSON.stringify({ message: 'LOOK_AROUND', ...(JSON.stringify(group).includes('task_name') ? { task_name: 'look' } : {}) }), status: 'completed' }]
        : last?.role === 'user' && asked.includes('MAKE_DOCUMENT')
        ? [{ type: 'custom_tool_call', id: `ct_${n}`, call_id: `call_${n}`, name: 'apply_patch',
          input: '*** Begin Patch\n*** Add File: codex-note.md\n+Synced note\n*** End Patch', status: 'completed' }]
        : last?.role === 'user' && asked.includes('SHELL_DOCUMENT')
        ? [{ type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: 'exec_command',
          arguments: JSON.stringify({ cmd: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: shell-note.md\n+Shell note\n*** End Patch\nEOF" }), status: 'completed' }]
        : plan
        ? [{ type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name: 'update_plan', arguments: JSON.stringify(plan), status: 'completed' }]
        : !tool
        ? [{ type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `FAKE_CODEX_REPLY ${n}`, annotations: [] }] }]
        : asked.includes('RUN_TWO_TOOLS')
          ? [call(1, 'first-by-codex.txt'), call(2, 'second-by-codex.txt')]
          : [call(1, 'made-by-codex.txt')];
      return sse(res, [
        ['response.created', { type: 'response.created', response: { id } }],
        ...items.map((item, i) => ['response.output_item.done', { type: 'response.output_item.done', output_index: i, item }]),
        ['response.completed', { type: 'response.completed', response: { id, usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } }],
      ]);
    }
    if (req.url.includes('/messages')) {
      if (req.url.includes('count_tokens')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ input_tokens: 1 }));
      }
      const id = `msg_fake_${n}`;
      const lastUser = JSON.stringify((j?.messages ?? []).filter((m) => m.role === 'user').at(-1) ?? '');
      const plan = CLAUDE_PLAN[planStep(j?.messages ?? [], (m) => m.role === 'user' && JSON.stringify(m).includes('tool_result'))];
      if (j?.stream && plan) return sse(res, claudeCalls(id, j.model, plan));
      if (j?.stream && /RUN_(TWO_)?TOOLS?/.test(lastUser) && !lastUser.includes('tool_result')) {
        // Two read-only calls: Claude runs those in parallel and asks for both at once.
        const commands = lastUser.includes('RUN_TWO_TOOLS') ? ['ls /etc', 'ls /usr'] : ['touch made-by-claude.txt'];
        return sse(res, claudeCalls(id, j.model, commands.map((command) => ['Bash', { command, description: 'look around' }])));
      }
      if (j?.stream && lastUser.includes('RUN_BACKGROUND') && !lastUser.includes('tool_result')) {
        return sse(res, claudeCalls(id, j.model, [['Bash', { command: 'sleep 5', description: 'long build', run_in_background: true }]]));
      }
      if (j?.stream && lastUser.includes('ASK_ME') && !lastUser.includes('tool_result')) {
        return sse(res, claudeCalls(id, j.model, [['AskUserQuestion', { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Green', description: 'Like the logo' }, { label: 'Blue', description: 'Like links' }] }] }]]));
      }
      if (!j?.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id, type: 'message', role: 'assistant', model: j?.model, content: [{ type: 'text', text: 'FAKE' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
      }
      return sse(res, [
        ['message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model: j?.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `FAKE_CLAUDE_REPLY ${n}` } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }],
        ['message_stop', { type: 'message_stop' }],
      ]);
    }
    res.writeHead(404);
    res.end('{}');
  }
}
server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => {
  process.stdout.write(`${server.address().port}\n`);
});
