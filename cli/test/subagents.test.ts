import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

/**
 * A subagent's work belongs to the session that started it. Codex writes each of its subagents, and each helper
 * of its own, as a file among the person's sessions; older versions of Claude Code did too. None is listed or
 * uploaded as a session: the session shows that it was started, and what it answered.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-subagents-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { listSessions, partsOf } = await import('../src/catalog.js');
const { codexInfo, readCodexSession } = await import('../src/agents/codex.js');
const { claudeInfo } = await import('../src/agents/claude.js');
const { trashSession, restoreSession } = await import('../src/trash.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { nativeCheck } = await import('../src/sync/daemon.js');
const { cloudId } = await import('../src/util.js');
const { readText } = await import('../src/sync/crypto.js');
const { upload } = await import('./upload.js');
const { fakeSupabase } = await import('./fake-supabase.js');

setSecret('refresh-token', 'rt');
const skip = !nativeCheck() && 'not built; npm run native';
const home = process.env.SF_HOME_OVERRIDE!;
const work = path.join(tmp, 'work');
const day = path.join(home, '.codex', 'sessions', '2027', '01', '01');
mkdirSync(day, { recursive: true });
mkdirSync(work, { recursive: true });

const uuid = (n: number) => `01a2d0f2-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ROOT = uuid(1);
const at = (s: number) => `2027-01-01T09:00:${String(s).padStart(2, '0')}.000Z`;
const item = (s: number, payload: object) => ({ timestamp: at(s), type: 'response_item', payload });
const says = (s: number, role: string, text: string) => item(s, { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] });
function rollout(id: string, meta: object, lines: object[]): string {
  const file = path.join(day, `rollout-2027-01-01T09-00-00-${id}.jsonl`);
  const first = { timestamp: at(0), type: 'session_meta', payload: { id, timestamp: at(0), cwd: work, source: 'cli', ...meta } };
  writeFileSync(file, [first, ...lines].map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}
const spawned = (parent: string, depth = 1) => ({ source: { subagent: { thread_spawn: { parent_thread_id: parent, depth, agent_nickname: 'Boole', agent_role: null } } } });
const patch = [
  item(3, { type: 'custom_tool_call', call_id: 'p1', name: 'apply_patch', input: '*** Begin Patch\n*** Add File: found.md\n+Found\n*** End Patch' }),
  item(4, { type: 'custom_tool_call_output', call_id: 'p1', output: 'Exit code: 0\nSuccess.' }),
];

// As Codex 0.180 writes them: what a subagent said comes as a message of its own kind, or as a user's with a notice in it.
const root = rollout(ROOT, { session_id: ROOT, thread_source: 'user' }, [
  says(1, 'user', 'Find the bug'),
  item(2, { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration', arguments: '{"message":"Look in src","task_name":"look"}', call_id: 'c1' }),
  item(3, { type: 'function_call_output', call_id: 'c1', output: '{"task_name":"/root/look"}' }),
  item(6, { type: 'agent_message', author: '/root/look', recipient: '/root', content: [{ type: 'input_text', text: 'Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/look\nPayload:\nIt is in the parser.' }] }),
  says(7, 'user', `<subagent_notification>\n${JSON.stringify({ agent_path: uuid(3), status: { completed: 'And in the lexer.' } })}\n</subagent_notification>`),
  says(8, 'assistant', 'Two bugs found.'),
]);
// A fork of the whole conversation, so it starts with the person's own words.
const childLines = [{ timestamp: at(2), type: 'session_meta', payload: { id: ROOT, session_id: ROOT, source: 'cli' } }, says(2, 'user', 'Find the bug'), ...patch, says(5, 'assistant', 'It is in the parser.')];
const child = rollout(uuid(2), { session_id: ROOT, forked_from_id: ROOT, parent_thread_id: ROOT, thread_source: 'subagent', ...spawned(ROOT) }, childLines);

test('what is a part of a session, and of which', () => {
  const reply = [says(1, 'user', 'x'), says(2, 'assistant', 'y')];
  const part = (meta: object) => codexInfo(rollout(uuid(9), meta, reply), 'a')?.partOf;
  assert.equal(part({ session_id: ROOT, parent_thread_id: uuid(2), ...spawned(uuid(2), 2) }), ROOT, "a subagent's subagent is the first session's");
  assert.equal(part(spawned(ROOT)), ROOT, 'an older version, which names only the parent');
  assert.equal(part({ session_id: ROOT, source: { subagent: { other: 'guardian' } } }), ROOT);
  assert.equal(part({ session_id: ROOT, source: { internal: 'guardian' }, thread_source: 'guardian_review' }), ROOT);
  const guardian = { source: { subagent: { other: 'guardian' } }, thread_source: 'guardian_review', originator: 'codex_vscode' };
  assert.equal(part({ session_id: uuid(9), parent_thread_id: ROOT, ...guardian }), ROOT, "Codex 0.177's review of an approval");
  assert.equal(part({ parent_thread_id: ROOT, ...guardian }), ROOT, 'without a session_id too');
  assert.equal(part({ source: { subagent: 'review' } }), '', 'it does not say whose');
  // The person's own: each start, and a fork they made.
  for (const source of ['cli', 'vscode', 'exec', 'mcp', { custom: 'x' }]) assert.equal(part({ session_id: uuid(9), source }), undefined);
  assert.equal(part({ session_id: uuid(9), forked_from_id: ROOT, thread_source: 'user' }), undefined);
  rmSync(path.join(day, `rollout-2027-01-01T09-00-00-${uuid(9)}.jsonl`));
});

test('only the session is listed, with what its subagents answered', () => {
  const all = listSessions();
  assert.deepEqual(all.map((e) => e.nativeId), [ROOT]);
  assert.deepEqual(listSessions().map((e) => e.nativeId), [ROOT], 'from the cache too');
  assert.deepEqual(partsOf(all[0]), [child]);
  const events = readCodexSession(root).events;
  assert.deepEqual(events.filter((e) => e.kind === 'message').map((e) => e.text), ['Find the bug', 'Two bugs found.']);
  assert.deepEqual(events.filter((e) => e.kind === 'tool_result').map((e) => e.output).slice(1), ['It is in the parser.', 'And in the lexer.']);
});

test('a subagent of an older Claude Code, whose file is beside its session', () => {
  const dir = path.join(tmp, 'old-claude');
  mkdirSync(dir);
  const file = path.join(dir, 'agent-a1b2c3d4.jsonl');
  const line = (isSidechain: boolean) => JSON.stringify({ type: 'user', uuid: 'u', parentUuid: null, isSidechain, sessionId: ROOT, cwd: work, timestamp: at(1), message: { role: 'user', content: 'Look in src' } }) + '\n';
  writeFileSync(file, line(true));
  assert.equal(claudeInfo(file, 'a')?.partOf, ROOT);
  writeFileSync(file, line(false));
  assert.equal(claudeInfo(file, 'a')?.partOf, undefined);
});

test('both programs read the same of them', { skip }, () => {
  const bin = nativeCheck()!;
  const info = (agent: string, file: string) => JSON.parse(execFileSync(bin, ['--probe', 'info', agent, 'default', file], { encoding: 'utf8' }));
  for (const f of [root, child]) assert.equal(info('codex', f).partOf, codexInfo(f, 'default')!.partOf);
  const file = path.join(tmp, 'agent-b1.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'user', uuid: 'u', parentUuid: null, isSidechain: true, sessionId: ROOT, timestamp: at(1), message: { role: 'user', content: 'x' } }) + '\n');
  assert.equal(info('claude', file).partOf, ROOT);
});

test('one that was saved as a session is hidden, and its documents are the session\'s', { skip }, async () => {
  const fake = fakeSupabase();
  writeFileSync(path.join(work, 'found.md'), 'Found\n');
  const id = (native: string) => cloudId('m-1', 'codex', 'default', native);
  const shown = () => fake.tables.sf_sessions.filter((s) => !s.deleted_at).map((s) => s.id).sort();
  const read = readFileSync(child, 'utf8');
  // As an sf that took it for a session saved it.
  rollout(uuid(2), {}, childLines);
  await upload(fake, { machineId: 'm-1', transcripts: 'off' });
  assert.deepEqual(shown(), [id(ROOT), id(uuid(2))].sort());

  writeFileSync(child, read);
  assert.equal((await upload(fake, { machineId: 'm-1', transcripts: 'off', dryRun: true })).pending, 1);
  const r = await upload(fake, { machineId: 'm-1', transcripts: 'off' });
  assert.deepEqual(r.failed, []);
  assert.deepEqual(shown(), [id(ROOT)]);
  assert.equal(fake.tables.sf_sessions.length, 2, 'hidden, not deleted');
  assert.ok(fake.tables.sf_files.some((f) => f.session_id === id(ROOT) && f.path === 'found.md'));
  const requests = fake.requests.length;
  const again = await upload(fake, { machineId: 'm-1', transcripts: 'off' });
  assert.deepEqual([again.sessions, again.pending, again.files ?? 0], [0, 0, 0]);
  assert.ok(fake.requests.slice(requests).every((q) => !/sf_api_(rm|ls|store_write)/.test(q.url)), 'once');

  const said = fake.tables.sf_messages.filter((m) => m.session_id === id(ROOT)).map((m) => JSON.parse(readText(m.body)!).text);
  assert.deepEqual(said, ['Find the bug', 'Two bugs found.']);
  const steps = fake.tables.sf_steps.filter((s) => s.session_id === id(ROOT)).flatMap((s) => JSON.parse(readText(s.body)!));
  assert.deepEqual(steps.filter((s: any) => s.name === 'subagent').map((s: any) => s.input.description), ['/root/look', uuid(3)]);
  assert.ok(steps.some((s: any) => s.kind === 'tool_result' && s.output === 'And in the lexer.'));
});

test('one saved as a session is hidden too when its transcript has moved since', { skip }, async () => {
  const fake = fakeSupabase();
  const shown = () => fake.tables.sf_sessions.filter((s) => !s.deleted_at).map((s) => s.id);
  const id = (native: string) => cloudId('m-2', 'codex', 'default', native);
  const read = readFileSync(child, 'utf8');
  rollout(uuid(2), {}, childLines);
  await upload(fake, { machineId: 'm-2', transcripts: 'off' });
  assert.ok(shown().includes(id(uuid(2))));

  // Codex archives a transcript by moving its file.
  const archive = path.join(home, '.codex', 'archived_sessions');
  mkdirSync(archive, { recursive: true });
  rmSync(child);
  writeFileSync(path.join(archive, path.basename(child)), read);
  const r = await upload(fake, { machineId: 'm-2', transcripts: 'off' });
  assert.deepEqual([r.failed, shown()], [[], [id(ROOT)]]);
  rmSync(archive, { recursive: true });
  writeFileSync(child, read);
});

test('sf rm takes them along, and sf restore brings them back', () => {
  const [e] = listSessions();
  trashSession(e, partsOf(e));
  assert.ok(!existsSync(root) && !existsSync(child));
  restoreSession(e.id);
  assert.ok(existsSync(root) && existsSync(child));
  assert.deepEqual(partsOf(listSessions()[0]), [child]);
});
