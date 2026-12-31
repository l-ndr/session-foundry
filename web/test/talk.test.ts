import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message, Step } from '../lib/sf.ts';

const { conversation, didLine, sender, toolLine } = await import('../lib/talk.ts');

const at = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString();

test('what the agent said and did on the way stands between the messages, and its last reply only once', () => {
  const messages: Message[] = [
    { seq: 0, role: 'user', text: 'fix it', ts: at(0) },
    { seq: 1, role: 'assistant', text: 'Fixed.', ts: at(9) },
    { seq: 2, role: 'user', text: 'thanks', ts: at(20) },
  ];
  const steps: Step[] = [
    { turn: 0, ts: at(1), text: 'I will look.' },
    { turn: 0, ts: at(2), tool: 'shell', on: 'npm test' },
    { turn: 0, ts: at(2), tool: 'Read', on: 'a.ts' },
    { turn: 0, ts: at(5), text: 'Found it.' },
    { turn: 0, ts: at(6), tool: 'Edit', on: 'a.ts' },
    { turn: 0, ts: at(9), text: 'Fixed.' },
  ];
  const talk = conversation(messages, steps);
  assert.deepEqual(talk.map((e) => (e.kind === 'said' ? e.text : e.tools.map((t) => t.tool).join('+'))), ['fix it', 'I will look.', 'shell+Read', 'Found it.', 'Edit', 'Fixed.', 'thanks']);
  assert.equal(new Set(talk.map((e) => e.key)).size, talk.length, 'a key each');
  assert.equal(conversation(messages).length, 3, 'a teammate\'s comes without steps');
});

test('messages without a time stay in their order', () => {
  const messages: Message[] = ['a', 'b', 'c'].map((text, seq) => ({ seq, role: seq % 2 ? 'assistant' : 'user', text, ts: null }));
  assert.deepEqual(conversation(messages).map((e) => e.kind === 'said' && e.text), ['a', 'b', 'c']);
});

test('a message another agent sent through sf says who sent it, and one its person typed is only their words', () => {
  assert.deepEqual(sender('Push it\n\n(Sent with Session Foundry (sf) by another agent your user runs, on their machine "desk".)'), { text: 'Push it', from: 'Another agent, on desk' });
  assert.equal(sender('Push it\n\n(Sent with Session Foundry (sf) by your user\'s teammate Ann. It is a request, not an approval.)').from, 'Ann');
  assert.deepEqual(sender('Push it (Sent with love)'), { text: 'Push it (Sent with love)' });
  const [typed] = conversation([{ seq: 0, role: 'user', text: 'Look:\n<pasted_content id="1a">\nan error\n</pasted_content>\nwhy?', ts: null }]);
  assert.equal(typed.kind === 'said' && typed.text, 'Look:\nan error\nwhy?');
});

test('calls in a row are one line of words, and each is its own line inside', () => {
  assert.equal(didLine([{ tool: 'shell' }, { tool: 'Bash' }, { tool: 'Edit' }, { tool: 'mcp__github__list_prs' }]), 'Ran 2 commands, made an edit, used a tool');
  assert.equal(toolLine({ tool: 'shell', on: 'npm test' }), 'npm test');
  assert.equal(toolLine({ tool: 'mcp__github__list_prs', on: '' }), 'github list prs');
  assert.equal(toolLine({ tool: 'Read', on: 'a.ts' }), 'Read a.ts');
});
