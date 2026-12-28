#!/usr/bin/env node
// Speaks just enough of Claude Code's stream-json protocol for the remote
// control unit tests. A message containing RUN_TOOL asks for approval first
// (WRITE_FILE: to write a file with the text in FAKE_CONTENT), one containing
// ASK_FIRST asks a question; one containing SLOW keeps working until it is
// interrupted.
import fs from 'node:fs';
import readline from 'node:readline';

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (process.env.FAKE_AGENT_LOG) fs.appendFileSync(process.env.FAKE_AGENT_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), config: process.env.CLAUDE_CONFIG_DIR ?? null }) + '\n');
let waiting = null;
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const j = JSON.parse(line);
  if (j.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: j.request_id, response: {} } });
    if (j.request.subtype === 'interrupt') out({ type: 'result', subtype: 'error_during_execution', is_error: false, result: '' });
    return;
  }
  if (j.type === 'control_response' && waiting) {
    const r = j.response.response;
    const said = waiting === 'ask-1' ? `the answer was: ${r.updatedInput?.response}` : `tool ran: ${r.updatedInput?.command}`;
    waiting = null;
    out({ type: 'assistant', message: { content: [{ type: 'text', text: r.behavior === 'allow' ? said : `tool refused: ${r.message}` }] }, parent_tool_use_id: null });
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    return;
  }
  if (j.type === 'user') {
    const text = j.message.content;
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `echo: ${text}` }] }, parent_tool_use_id: null });
    if (text.includes('SLOW')) return;
    if (text.includes('RUN_TOOL')) {
      waiting = 'req-1';
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'rm -rf build' } }] }, parent_tool_use_id: null });
      out({ type: 'control_request', request_id: 'req-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf build' }, permission_suggestions: [] } });
      return;
    }
    if (text.includes('WRITE_FILE')) {
      waiting = 'req-2';
      const input = { file_path: 'notes/plan.md', content: process.env.FAKE_CONTENT ?? '' };
      out({ type: 'control_request', request_id: 'req-2', request: { subtype: 'can_use_tool', tool_name: 'Write', input, permission_suggestions: [] } });
      return;
    }
    if (text.includes('ASK_FIRST')) {
      waiting = 'ask-1';
      const input = { questions: [{ question: 'Force-push over main?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
      out({ type: 'control_request', request_id: 'ask-1', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input } });
      return;
    }
    out({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
  }
});
