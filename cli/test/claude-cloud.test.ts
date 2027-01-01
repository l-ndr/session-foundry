import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// A Claude cloud session through Claude Code's own commands, with a program of
// the test's in its place that answers as the real one does (checked with 2.1.358).
const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-cloud-test-'));
const bin = path.join(tmp, 'bin');
const dir = path.join(tmp, '.claude');
mkdirSync(path.join(dir, 'projects'), { recursive: true });
mkdirSync(bin);
Object.assign(process.env, { SF_HOME_OVERRIDE: tmp, SF_STATE_DIR: path.join(tmp, 'state'), SF_CREDSTORE: 'file', FAKE: tmp, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
delete process.env.CLAUDE_CONFIG_DIR;
const { asTelemetry, cloudConversation, cloudProject, cloudThread, cloudTitle, copyCloud, saveCloud, tellCloud } = await import('../src/agents/claude-cloud.js');
const { cloudEvents } = await import('../../providers/supabase/functions/sf-api/index.js');

const THREAD = 'cse_01AbCdEfGh23456789';
const at = (s: number) => new Date(Date.parse('2026-12-01T09:00:00Z') + s * 1000).toISOString();
let n = 0;
const line = (type: string, content: unknown, s: number, more: object = {}) => {
  const e = { type, uuid: `u${n}`, parentUuid: n ? `u${n - 1}` : null, sessionId: 'copy', timestamp: at(s), remoteSourced: true, message: { role: type, content, ...(type === 'assistant' && { model: 'claude-x' }) }, ...more };
  n++;
  return e;
};
const wake = '<wake reason="mention"><project id="p"><thread ts="a"><message trigger="true" from="human">add a test &amp; run it</message></thread></project></wake>';
const LINES = [
  line('user', wake, 0),
  line('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }], 1),
  line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'no such script', is_error: true }], 2),
  // Claude Code's own words, in the middle of it.
  line('assistant', [{ type: 'text', text: 'No response requested.' }], 2, { message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }),
  line('user', [{ type: 'text', text: 'This session is being continued from a previous conversation that ran out of context.' }], 2, { isCompactSummary: true }),
  line('assistant', [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: 'a.ts', content: 'x'.repeat(5000) } }], 3),
  line('user', [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }], 4),
  line('assistant', [{ type: 'tool_use', id: 't3', name: 'mcp__hearthbot__post_message', input: { text: `The test is in. ${'y'.repeat(2000)} END` } }], 5),
  line('user', [{ type: 'tool_result', tool_use_id: 't3', content: '{}' }], 6),
  // What copying it here adds.
  line('assistant', [{ type: 'text', text: 'No response requested.' }], 60, { message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }),
  line('user', 'This session is being continued from another machine.', 61, { isMeta: true, remoteSourced: undefined }),
  line('user', '<command-name>/usage</command-name>', 62, { remoteSourced: undefined }),
];
const EVENTS = cloudConversation(LINES);

test('a cloud session is known by its link or either form of its id', () => {
  for (const id of [THREAD, 'session_01AbCdEfGh23456789', 'https://claude.ai/code/session_01AbCdEfGh23456789?from=cli&m=0', 'claude.ai/code/session_01AbCdEfGh23456789']) assert.equal(cloudThread(id), THREAD);
  for (const id of ['k3f9', 'session_', '--help', 'https://evil.test/code/session_01AbCdEfGh23456789', 'session_01AbCdEfGh23456789; rm', 'session_01AbCdEfGh23456789/../x']) assert.equal(cloudThread(id), undefined, id);
});

test('a copy is saved as what was said and done there, and nothing of the copying', () => {
  const [[id, saved]] = [...cloudEvents(batch(asTelemetry(THREAD, EVENTS)))];
  assert.equal(id, THREAD);
  assert.deepEqual(saved.map((e: any) => e.role ?? e.step.name ?? e.step.kind), ['user', 'shell', 'tool_result', 'Write', 'assistant']);
  assert.equal(saved[0].text, 'add a test & run it');
  assert.equal(saved[2].step.output, 'no such script');
  assert.ok(saved[3].step.input.content.length < 1000, 'a file it wrote is shortened');
  assert.match(saved[4].text, /^The test is in\. y{2000} END$/, 'what it posted is whole');
});
const batch = (records: Record<string, string>[]) => ({ resourceLogs: [{ scopeLogs: [{ logRecords: records.map((r) => ({ attributes: Object.entries(r).map(([key, stringValue]) => ({ key, value: { stringValue } })) })) }] }] });

test('a long copy goes in parts, never cut between two events of one time', { skip: !existsSync(fileURLToPath(new URL('../../../cli/native/bin', import.meta.url))) && 'no native program' }, async () => {
  const secret = ['ghp', 'a1B2c3D4'.repeat(4) + 'e5F6'].join('_');
  const events = [0, 1, 2, 2, 3].map((s, i) => ({ kind: 'message' as const, role: 'user' as const, text: `${i} ${i ? 'word '.repeat(110_000) : secret}`, ts: at(s) }));
  const sent: any[] = [];
  await saveCloud({ call: async (op: string, body: any) => (assert.equal(op, 'telemetry'), sent.push(body), {}) } as any, THREAD, events, `Keys ${secret}`, { id: 'chan_1', name: `Plan ${secret}` });
  const parts = sent.map((b) => b.resourceLogs[0].scopeLogs[0].logRecords.map((r: any) => r.attributes.find((a: any) => a.key === 'prompt').value.stringValue));
  assert.deepEqual(parts.map((p) => p.map((t: string) => t[0]).join('')), ['0123', '4']);
  assert.match(sent[0].resourceLogs[0].scopeLogs[0].logRecords[0].attributes.find((a: any) => a.key === 'sf.title').value.stringValue, /^Keys /);
  const kept = JSON.stringify(sent);
  assert.ok(kept.includes('chan_1') && kept.includes('Plan '));
  assert.ok(!JSON.stringify(sent).includes(secret), 'secrets are taken out before it leaves');
});

test("a copy tells what the person wrote elsewhere for it, and neither notices nor what the thread said to itself", () => {
  const row = (id: string, text: string, own_words = true) => ({ id, text, own_words });
  const said = (text: string, s: number) => line('assistant', [{ type: 'text', text }], s);
  const post = (text: string, s: number) => line('assistant', [{ type: 'tool_use', id: `p${s}`, name: 'mcp__hearthbot__post_message', input: { text } }], s);
  const lines = [
    line('user', '<session-context nonce="x">\nThread title: "Fix the login"\n</session-context>', 0, { isMeta: true }),
    line('user', '<relay from="coordinator"><cited>fix it</cited><note>Start here.</note></relay>', 1, { isMeta: true, hearthRelayRows: [row('m1', 'fix it'), row('m2', 'a note', false)] }),
    said('Looking.', 2),
    { ...line('attachment', '', 3), message: undefined, attachment: { type: 'queued_command', prompt: '<relay/>', hearthRelayRows: [row('m1', 'fix it'), { id: 'm3', text: 'and the tests', author_kind: 'owner' }, { id: 'm4', text: 'noted', author_kind: 'agent' }] } },
    post('Both are done.', 4),
    said('Resolved the thread.', 5),
    line('user', '<task-notification>\n<status>pending</status>\n</task-notification>', 6),
    said('Nothing new.', 7),
    line('user', '<relay from="thread"><note>Hello.</note></relay>', 8, { isMeta: true }),
  ];
  assert.deepEqual(cloudConversation(lines).map((e: any) => `${e.role}: ${e.text}`), ['user: fix it', 'assistant: Looking.', 'user: and the tests', 'assistant: Both are done.']);
  assert.equal(cloudTitle(lines), 'Fix the login');
  assert.equal(cloudTitle(LINES), undefined);
});

const posix = { skip: process.platform === 'win32' && 'the stand-in is a shell script' };
if (!posix.skip) {
  // Answers as Claude Code does: it copies only into a checkout of the session's repository.
  writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), { execSync } = require('child_process');
const a = process.argv.slice(2), home = process.env.FAKE;
fs.appendFileSync(path.join(home, 'calls'), JSON.stringify({ a, cwd: process.cwd(), input: fs.readFileSync(0, 'utf8') }) + '\\n');
if (a.includes('--cloud')) {
  const id = a[a.indexOf('--cloud') + 1], ok = id !== 'session_gone00000';
  console.log(JSON.stringify(ok ? { ok, session_id: id } : { ok, session_id: id, error: 'Session not found: ' + id }));
  process.exit(ok ? 0 : 1);
}
let origin = '';
try { origin = execSync('git remote get-url origin', { stdio: 'pipe' }).toString(); } catch {}
if (!origin.includes('dev/app')) { console.error('Run claude --teleport x from a checkout of dev/app.'); process.exit(1); }
const dir = path.join(home, '.claude', 'projects', 'copy');
fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
fs.copyFileSync(path.join(home, 'lines'), path.join(dir, 'copy-id.jsonl'));
console.log(JSON.stringify({ is_error: false, session_id: 'copy-id' }));
`);
  chmodSync(path.join(bin, 'claude'), 0o755);
}
const account = { agent: 'claude' as const, name: 'work', dir };
const calls = () => readFileSync(path.join(tmp, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('a message goes by stdin, and a refusal names the account', posix, () => {
  assert.equal(tellCloud(account, THREAD, '--now do "it"'), 'https://claude.ai/code/session_01AbCdEfGh23456789');
  const { a, input } = calls().at(-1);
  assert.deepEqual([a, input], [['-p', '--cloud', 'session_01AbCdEfGh23456789', '--output-format', 'json'], '--now do "it"']);
  assert.throws(() => tellCloud(account, 'cse_gone00000', 'x'), /Session not found[\s\S]*account work\. Another one: --account/);
});

test('copying needs no checkout, and leaves nothing behind', posix, () => {
  writeFileSync(path.join(tmp, 'lines'), LINES.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const { events, left, from } = copyCloud(account, THREAD, 'machine');
  assert.equal(from, undefined);
  assert.deepEqual(events, EVENTS);
  assert.match(left, /^[0-9a-f]{32}$/);
  assert.ok(!existsSync(path.join(dir, 'projects', 'copy')));
  assert.ok(!existsSync(calls().at(-1).cwd));
  // Of one that Claude Code summarized, there is only what came after.
  writeFileSync(path.join(tmp, 'lines'), [{ type: 'system', subtype: 'compact_boundary', uuid: 'b', parentUuid: null, timestamp: at(3) }, { ...LINES[5], parentUuid: 'b' }, ...LINES.slice(6)].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const later = copyCloud(account, THREAD, 'machine');
  assert.deepEqual([later.from, later.events], [at(3), EVENTS.slice(3)]);
});

test('sf send reaches a cloud session with no sign-in to sf, and only with a message', posix, () => {
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const sf = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', cwd: tmp, env: process.env });
  const sent = JSON.parse(sf('send', 'session_01AbCdEfGh23456789', 'go on', '--json').stdout);
  assert.deepEqual([sent.state, sent.thread], ['sent', THREAD]);
  assert.match(sf('send', THREAD, 'go on', '--now').stderr, /--now doesn't work with a cloud session/);
  assert.match(sf('sync', '--account', 'x').stderr, /--account goes with a cloud session/);
  assert.match(sf('sync', THREAD, '--dry-run').stderr, /--dry-run doesn't go with a cloud session/);
  assert.match(sf('sync', THREAD).stderr, /sf login/);
});

test("a copy knows the thread's Claude project, by name where anything it was sent says it", () => {
  const sent = (tag: string, more: object = {}) => line('user', `<wake reason="mention">\n  <project ${tag} type="project"><thread ts="a"></thread></project></wake>`, 0, more);
  assert.deepEqual(cloudProject([sent('id="chan_1"'), sent('id="chan_1" name="Launch &amp; after"')]), { id: 'chan_1', name: 'Launch & after' });
  assert.deepEqual(cloudProject([sent('id="chan_1"')]), { id: 'chan_1' });
  assert.equal(cloudProject([sent('id="chan_1"', { remoteSourced: undefined }), line('user', 'see <wake><project id="chan_2">', 1)]), undefined, 'not what somebody only quotes');
});
