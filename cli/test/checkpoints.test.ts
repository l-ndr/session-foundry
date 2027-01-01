// Sync across process boundaries, using synthetic transcripts and a loopback Supabase.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { unreadable } from './unreadable.js';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sf-review-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const home = path.join(tmp, 'home');
const state = path.join(tmp, 'state');
// Windows may enumerate SystemRoot as SYSTEMROOT. Winsock needs it to
// load providers even for a connection to the loopback test server.
const keep = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATHEXT']);
for (const key of Object.keys(process.env)) {
  if (!keep.has(key.toUpperCase())) delete process.env[key];
}
Object.assign(process.env, { HOME: home, USERPROFILE: home, SF_HOME_OVERRIDE: home, SF_CREDSTORE: 'file', SF_STATE_DIR: state });
const { fakeSupabase } = await import('./fake-supabase.js');
const { upload } = await import('./upload.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { listAccounts, renameAccount } = await import('../src/accounts.js');
const { claudeInfo, parseClaude, readClaudeSession } = await import('../src/agents/claude.js');
const { Api } = await import('../src/sync/api.js');
const { prune, cloudTrash, markDeleted } = await import('../src/sync/engine.js');

function fixture() {
  for (const p of [home, state]) fs.rmSync(p, { recursive: true, force: true });
  setSecret('refresh-token', 'rt');
  setSecret('content-key', Buffer.alloc(32, 7).toString('base64'));
  const dir = path.join(home, '.claude', 'projects', '-demo');
  fs.mkdirSync(dir, { recursive: true });
  const sessionId = crypto.randomUUID();
  const file = path.join(dir, sessionId + '.jsonl');
  const fake = fakeSupabase();
  const line = (type: string, content: string | object[], parentUuid: string | null = null) => ({
    type, uuid: crypto.randomUUID(), sessionId, cwd: home, parentUuid, timestamp: new Date().toISOString(),
    message: { role: type, content: typeof content === 'string' ? [{ type: 'text', text: content }] : content },
  });
  const q = line('user', 'first question');
  const a = line('assistant', 'first answer', q.uuid);
  const tool = (name: string, failed: boolean) => {
    const call = line('assistant', [{ type: 'tool_use', id: 't1', name, input: { file_path: path.join(home, 'sample.md') } }], q.uuid);
    return [call, line('user', [{ type: 'tool_result', tool_use_id: 't1', is_error: failed, content: failed ? 'failed' : 'demo content' }], call.uuid)];
  };
  const sync = async (lines?: object[], machineId = 'm1', transcripts: 'off' | 'all' = 'off') => {
    if (lines) fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const r = await upload(fake, { machineId, transcripts });
    assert.deepEqual(r.failed, []);
    return r;
  };
  const messages = () => fake.tables.sf_messages.map((r) => JSON.parse(r.body.slice(3)).text);
  return { fake, file, line, q, a, tool, sync, messages };
}

test('an unsuccessful edit does not upload a pre-existing document', async () => {
  const { fake, q, tool, sync } = fixture();
  fs.writeFileSync(path.join(home, 'sample.md'), 'demo content');
  await sync([q, ...tool('Edit', true)]);
  assert.equal(fake.tables.sf_files.length, 0);
});

test('a read failure retries only that document without another transcript edit', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, async () => {
  const { fake, file, q, line, sync } = fixture();
  const files = ['blocked.md', 'ok.md', 'deleted.md'];
  const calls = files.map((name) => ({ type: 'tool_use', name: 'Write', id: name, input: { file_path: path.join(home, name) } }));
  const call = line('assistant', calls, q.uuid);
  const done = line('user', calls.map(({ id }) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })), call.uuid);
  fs.writeFileSync(file, [q, call, done].map((x) => JSON.stringify(x)).join('\n') + '\n');
  const blocked = path.join(home, files[0]);
  fs.writeFileSync(blocked, 'later', { mode: 0 });
  fs.writeFileSync(path.join(home, files[1]), 'now');
  const first = await upload(fake, { machineId: 'm1', transcripts: 'off' });
  assert.equal(first.failed.length, 1);
  assert.deepEqual(fake.tables.sf_files.map((f) => f.path), ['ok.md']);

  assert.equal((await upload(fake, { machineId: 'm1', transcripts: 'off', dryRun: true })).files, 1);
  // Retrying the blocked file must not pick up unrelated local edits.
  fs.writeFileSync(path.join(home, 'ok.md'), 'local edits');
  fs.chmodSync(blocked, 0o600);
  assert.equal((await sync()).files, 1);
  assert.deepEqual(fake.tables.sf_files.map((f) => f.path).sort(), ['blocked.md', 'ok.md']);
  assert.equal((await upload(fake, { machineId: 'm1', transcripts: 'off', dryRun: true })).files, 0);
});

test('a retry restores document bytes retired after the last durable checkpoint', async () => {
  const { fake, q, tool, sync } = fixture();
  const doc = path.join(home, 'sample.md');
  const checkpoint = path.join(state, 'files-state.json');
  const lines = [q, ...tool('Write', false)];
  fs.writeFileSync(doc, 'original');
  await sync(lines);
  const before = fs.readFileSync(checkpoint);
  const [original] = fake.files.keys();
  fs.writeFileSync(doc, 'another version');
  await sync([...lines, ...tool('Edit', false)]);
  assert.ok(!fake.files.has(original));

  // The process stopped after the upload, before the new checkpoint was saved.
  fs.writeFileSync(checkpoint, before);
  fs.writeFileSync(doc, 'original');
  fs.utimesSync(doc, 1, 1);
  await sync();
  assert.ok(fake.files.has(original));
  assert.ok(original.endsWith('/' + fake.tables.sf_files[0].name));
});

test('a lost document batch response protects copies shared by another row', async () => {
  const { fake, file, q, line, tool, sync } = fixture();
  const doc = path.join(home, 'sample.md');
  const other = path.join(home, 'second.md');
  const lines = [q, ...tool('Write', false)];
  fs.writeFileSync(doc, 'original');
  await sync(lines);
  const [original] = fake.files.keys();
  fs.writeFileSync(doc, 'replacement');
  fs.writeFileSync(other, 'original');
  const calls = [doc, other].map((file_path, i) => ({ type: 'tool_use', id: 'write' + i, name: 'Write', input: { file_path } }));
  const call = line('assistant', calls, lines.at(-1)!.uuid);
  const done = line('user', calls.map(({ id }) => ({ type: 'tool_result', tool_use_id: id, content: 'ok' })), call.uuid);
  fs.appendFileSync(file, JSON.stringify(call) + '\n' + JSON.stringify(done) + '\n');
  const impl = fake.impl;
  fake.impl = async (url, init) => {
    const response = await impl(url, init);
    return String(url).endsWith('/files_put') && JSON.parse(String(init!.body)).documents?.length
      ? new Response('lost response', { status: 400 }) : response;
  };
  assert.equal((await upload(fake, { machineId: 'm1', transcripts: 'off' })).failed.length, 1);
  assert.equal(fake.tables.sf_files.length, 2);
  fake.impl = impl;
  fs.unlinkSync(other);
  await sync();
  assert.ok(fake.files.has(original), 'the second document still uses this copy');
});

test('a read split across syncs only saves the line count', async () => {
  const { fake, q, tool, sync } = fixture();
  const [call, result] = tool('Read', false);
  await sync([q, call]);
  await sync([q, call, result]);
  assert.doesNotMatch(JSON.stringify(fake.tables.sf_steps), /demo content/);
  assert.match(JSON.stringify(fake.tables.sf_steps), /\[1 lines\]/);
});

test('a failed read split across syncs keeps the error instead of counting lines', async () => {
  const { fake, q, tool, sync } = fixture();
  const [call, result] = tool('Read', true);
  await sync([q, call]);
  await sync([q, call, result]);
  const steps = fake.tables.sf_steps.flatMap((s) => JSON.parse(s.body.slice(3)));
  assert.ok(steps.some((s) => s.kind === 'tool_result' && s.isError && s.output === 'failed'));
});

test('compaction and parallel tools preserve history across checkpoints and rewinds', async () => {
  const { fake, file, q, a, line, sync, messages } = fixture();
  const boundary = { ...line('system', ''), subtype: 'compact_boundary', logicalParentUuid: a.uuid };
  const ask = line('user', 'two tools', boundary.uuid);
  const call = (id: string, parent: string) => line('assistant', [{ type: 'tool_use', name: 'Bash', id, input: {} }], parent);
  const result = (id: string, parent: string) => line('user', [{ type: 'tool_result', tool_use_id: id, content: id }], parent);
  const one = call('one', ask.uuid);
  const two = call('two', one.uuid);
  const results = [result('one', one.uuid), result('two', two.uuid)];
  const answer = line('assistant', 'both done', results[1].uuid);
  const lines = [q, a, line('user', 'discarded', a.uuid), boundary];
  await sync(lines);
  lines.push(ask, one, two);
  await sync(lines);
  for (const item of [...results, answer]) {
    lines.push(item);
    assert.equal((await sync(lines)).lines, 1, 'an ordinary append sends just its new line');
  }
  for (const rewind of [false, true]) {
    if (rewind) {
      lines.push(line('user', 'discard', answer.uuid), line('user', 'keep', answer.uuid));
      await sync(lines);
    }
    const local = readClaudeSession(file).events;
    assert.deepEqual(local, parseClaude(lines).events);
    assert.deepEqual(messages(), ['first question', 'first answer', 'two tools', 'both done', ...(rewind ? ['keep'] : [])]);
    assert.deepEqual(local.filter((e) => e.kind === 'message').map((e) => e.text), messages());
    const steps = fake.tables.sf_steps.flatMap((r) => JSON.parse(r.body.slice(3)));
    for (const events of [local, steps]) {
      assert.deepEqual(events.filter((e) => e.kind === 'tool_result').map((e) => e.callId), ['one', 'two']);
    }
  }
});

test('lines written before the ones they follow lose nothing of what came before', async () => {
  const { fake, file, q, a, line, sync, messages } = fixture();
  const call = (id: string, parent: string) => line('assistant', [{ type: 'tool_use', name: 'Bash', id, input: {} }], parent);
  const result = (id: string, parent: string) => line('user', [{ type: 'tool_result', tool_use_id: id, content: id }], parent);
  const ask = line('user', 'two tools', a.uuid);
  const one = call('one', ask.uuid);
  const first = result('one', one.uuid);
  const two = call('two', first.uuid);
  const second = result('two', two.uuid);
  const answer = line('assistant', 'both done', second.uuid);
  await sync([q, a, ask, one, two, first, second, answer]);
  const said = ['first question', 'first answer', 'two tools', 'both done'];
  assert.deepEqual(messages(), said);
  assert.deepEqual(readClaudeSession(file).events.filter((e) => e.kind === 'message').map((e) => e.text), said);
  assert.equal(fake.tables.sf_steps.flatMap((r) => JSON.parse(r.body.slice(3))).filter((s) => s.kind === 'tool_result').length, 2);
});

test('half an emoji in a line loses nothing of the conversation', async () => {
  const { fake, file, line, q, a, messages } = fixture();
  const more = line('user', 'cut CUT here', a.uuid);
  const last = line('assistant', 'second answer', more.uuid);
  // As JavaScript writes text that was cut inside an emoji; a whole one, and an escaped backslash, stay as they are.
  const text = [q, a, more, last].map((l) => JSON.stringify(l).replace('CUT', String.raw`\ud83d and \ud83d\ude00 and \\ud83d`)).join('\n') + '\n';
  fs.writeFileSync(file, text);
  assert.deepEqual((await upload(fake, { machineId: 'm1', transcripts: 'off' })).failed, []);
  assert.deepEqual(messages(), ['first question', 'first answer', 'cut \ufffd and \u{1f600} and \\ud83d here', 'second answer']);
});

test('a very long conversation goes up in parts, also when an answer is lost', async () => {
  const { fake, line, sync, messages } = fixture();
  const lines: ReturnType<typeof line>[] = [];
  for (let i = 0; i < 150; i++) lines.push(line(i % 2 ? 'assistant' : 'user', `${i} ` + 'word '.repeat(10_000), lines.at(-1)?.uuid ?? null));
  await sync(lines);
  /** The parts sent, each with the messages it stands for; the ranges follow one another, with no gap and no overlap. */
  const parts = () => {
    const sent = fake.requests.filter((r) => r.url.endsWith('/store_write')).map((r) => r.body);
    assert.ok(sent.length > 1 && Math.max(...sent.map((b) => JSON.stringify(b).length)) < 2_000_000);
    const all = sent.map((b) => b.sessions[0]);
    assert.deepEqual(all.map((s) => Boolean(s.partial)), all.map((_, i) => i < all.length - 1), 'only the last makes it whole');
    const ranges = all.map((s) => s.replace?.messages).filter(Boolean);
    ranges.forEach((r, i) => i && assert.equal(r.from, ranges[i - 1].to));
    return all;
  };
  parts();
  assert.equal(new Set(fake.tables.sf_messages.map((m) => m.seq)).size, 150);
  // Written again from another start: what it had besides goes. The answer to a part in the middle is lost
  // on the way: it is sent again, and changes nothing.
  fake.requests.length = 0;
  const impl = fake.impl;
  let n = 0;
  fake.impl = async (url, init) => {
    const response = await impl(url, init);
    return String(url).endsWith('/store_write') && ++n === 2 ? new Response('', { status: 502 }) : response;
  };
  const other = lines.slice(1).map((l, i) => ({ ...l, parentUuid: i ? l.parentUuid : null }));
  await sync(other);
  fake.impl = impl;
  const again = fake.requests.filter((r) => r.url.endsWith('/store_write'));
  assert.deepEqual(again[1].body, again[2].body);
  fake.requests.splice(fake.requests.indexOf(again[2]), 1);
  parts();
  assert.equal(fake.tables.sf_messages.length, 149);
  assert.deepEqual(messages().map((t) => parseInt(t)).sort((x, y) => x - y), Array.from({ length: 149 }, (_, i) => i + 1));
});

test('removing the final reply removes its saved message', async () => {
  const { q, a, sync, messages } = fixture();
  await sync([q, a]);
  await sync([q]);
  assert.deepEqual(messages(), ['first question']);
});

test('editing the first prompt replaces the whole conversation across checkpoints', async () => {
  const { fake, file, q, a, line, sync, messages } = fixture();
  await sync([q, a]);
  const replacement = line('user', 'replacement');
  const lines = [q, a, replacement];
  await sync(lines);
  assert.deepEqual(messages(), ['replacement']);
  assert.equal(claudeInfo(file, 'default')?.title, 'replacement');
  assert.equal(JSON.parse(fake.tables.sf_sessions[0].meta.slice(3)).title, 'replacement');
  assert.equal((await sync([...lines, line('assistant', 'new answer', replacement.uuid)])).lines, 1);
  assert.deepEqual(messages(), ['replacement', 'new answer']);
});

test('a writer locks before deciding a checkpoint is current, but a dry run can still look', async () => {
  const { q, fake, sync } = fixture();
  await sync([q]);
  const lock = path.join(state, 'sync.lock');
  fs.writeFileSync(lock, '');
  await assert.rejects(sync(), /already running/);
  fs.writeFileSync(lock, String(process.pid));
  await assert.rejects(sync(), /already running/);
  const dry = await upload(fake, { machineId: 'm1', transcripts: 'off', dryRun: true });
  assert.equal(dry.pending, 0);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
});

test('the saved conversation follows the same branch as the local reader', async () => {
  const { q, a, line, sync, messages } = fixture();
  const original = line('user', 'abandoned question', a.uuid);
  const revised = line('user', 'revised question', a.uuid);
  const lines = [q, a, original, line('assistant', 'old reply', original.uuid), revised, line('assistant', 'new reply', revised.uuid)];
  await sync(lines.slice(0, 4));
  await sync(lines);
  assert.deepEqual(messages(), parseClaude(lines).events.map((e) => e.kind === 'message' ? e.text : ''));
});

test('after a rename the current account can read the whole session', async () => {
  const { fake, q, a, line, sync } = fixture();
  await sync([q, a]);
  renameAccount('claude', listAccounts()[0].name, 'work');
  await sync();
  await sync([q, a, line('user', 'next', a.uuid)]);
  const id = fake.tables.sf_sessions.find((s) => s.account === 'work')?.id;
  assert.equal(fake.tables.sf_messages.filter((m) => m.session_id === id).length, 3);
  // One session, not two: the copy under the old name is hidden, and shown again if the name comes back.
  const shown = () => fake.tables.sf_sessions.filter((s) => !s.deleted_at).map((s) => s.account);
  assert.deepEqual(shown(), ['work']);
  const old = fake.tables.sf_sessions.find((s) => s.deleted_at).account;
  renameAccount('claude', 'work', old);
  await sync();
  assert.deepEqual(shown(), [old]);
  // One hidden with sf rm on another machine stays so.
  fake.tables.sf_sessions.find((s) => s.account === old).deleted_at = 'then';
  await sync([q, a, line('user', 'more', a.uuid)]);
  assert.deepEqual(shown(), []);
});

test('re-registering the machine creates a usable copy of every document', async () => {
  const { fake, q, tool, sync } = fixture();
  fs.writeFileSync(path.join(home, 'sample.md'), 'demo content');
  const [call, done] = tool('Write', false);
  await sync([q, call]);
  assert.equal(fake.tables.sf_files.length, 0);
  await sync([q, call, done]);
  const previous = fake.tables.sf_files[0].name;
  fs.writeFileSync(path.join(home, 'sample.md'), 'unrelated edit outside the agent');
  await sync([q, call, done, { ...q, uuid: 'followup', parentUuid: done.uuid }]);
  assert.equal(fake.tables.sf_files[0].name, previous);
  fs.writeFileSync(path.join(home, 'sample.md'), 'demo content');
  await sync(undefined, 'm2');
  const row = fake.tables.sf_files.find((f) => f.machine_id === 'm2');
  assert.ok(row && [...fake.files.keys()].some((k) => k.endsWith('/' + row.session_id + '/files/' + row.name)));
});

test('losing the response after the database commits does not delete a referenced chunk', async () => {
  const { fake, file, q } = fixture();
  const impl = fake.impl;
  fake.impl = async (url, init) => {
    const response = await impl(url, init);
    if (init?.method === 'POST' && String(url).endsWith('/sf_sessions') && String(init.body).includes('"chunks"')) {
      return new Response('lost response', { status: 502 });
    }
    return response;
  };
  fs.writeFileSync(file, JSON.stringify(q) + '\n');
  await upload(fake, { machineId: 'm1', transcripts: 'all' });
  const row = fake.tables.sf_sessions[0];
  for (const name of JSON.parse(row.chunks.slice(3))) assert.ok([...fake.files.keys()].some((k) => k.endsWith('/' + name)));
});

test('what an upload that was killed left in Storage is deleted by the next one', async () => {
  const { fake, q, a, sync, file } = fixture();
  fs.writeFileSync(file, JSON.stringify(q) + '\n');
  await upload(fake, { machineId: 'm1', transcripts: 'all' });
  const folder = [...fake.files.keys()][0].replace(/\/[^/]*$/, '');
  const used = [...fake.files.keys()];
  const list = path.join(state, 'uploading');
  assert.ok(!fs.existsSync(list), 'nothing left to settle');
  fake.files.set(`${folder}/orphan`, Buffer.from('x'));
  const theirs = 'someone-else/s1/other';
  fake.files.set(theirs, Buffer.from('x'));
  fs.writeFileSync(list, [`${folder}/orphan`, ...used, theirs].join('\n') + '\n');
  fs.appendFileSync(file, JSON.stringify(a) + '\n');
  await upload(fake, { machineId: 'm1', transcripts: 'off' });
  assert.deepEqual([...fake.files.keys()].sort(), [...used, theirs].sort());
  assert.ok(!fs.existsSync(list));
  await sync();
});

test('prune skips a new manifest and retries only retired names after a failed delete', async () => {
  const { fake } = fixture();
  const row = { id: 'demo', meta: 'p1.{"local":true}', chunks: 'p1.["old"]' };
  fake.tables.sf_sessions.push(row);
  const api = new Api({ address: 'http://localhost' }, ((url: any, init: any) => fake.impl(url, init)) as typeof fetch);
  // Another machine uploads between the list and the prune.
  let between = true;
  let failing = false;
  const real = fake.impl;
  fake.impl = (async (url: any, init: any) => {
    if (failing && String(url).endsWith('/files_rm')) return new Response('{"code":"denied","message":"interrupted"}', { status: 403 });
    const answer = await real(url, init);
    if (between && String(url).endsWith('/ls')) Object.assign(row, { meta: 'p1.{}', chunks: 'p1.["new"]' });
    return answer;
  }) as typeof fake.impl;
  assert.deepEqual(await prune(api), { sessions: 0, files: 0 });
  assert.equal(row.chunks, 'p1.["new"]');
  between = false;
  Object.assign(row, { meta: 'p1.{"local":true}', chunks: 'p1.["old"]' });
  failing = true;
  await assert.rejects(prune(api), /interrupted/);
  Object.assign(row, { meta: 'p1.{}', chunks: 'p1.["new"]' });
  for (const name of ['old', 'new']) fake.files.set(`user-1/demo/${name}`, Buffer.alloc(0));
  failing = false;
  assert.deepEqual(await prune(api), { sessions: 1, files: 1 });
  assert.deepEqual([...fake.files.keys()], ['user-1/demo/new']);
  assert.equal(row.chunks, 'p1.["new"]');
});

test('cloud trash and restore only affect the caller', async () => {
  const { fake, sync, q } = fixture();
  await sync([q]);
  const api = new Api({ address: 'http://localhost' }, fake.impl);
  const row = fake.tables.sf_sessions[0];
  fake.tables.sf_sessions.push({ ...row, owner_id: 'other', id: 'shared', deleted_at: 'then' });
  await markDeleted(api, row.id, true);
  assert.deepEqual((await cloudTrash(api)).map((t) => t.id), [row.id]);
  await markDeleted(api, row.id, false);
  assert.deepEqual(await cloudTrash(api), []);
  assert.equal(fake.tables.sf_sessions[1].deleted_at, 'then');
});

test('unreadable settings and secrets in a team path hold back the upload until a safe retry', async () => {
  const { fake, file, q, sync } = fixture();
  const literal = 'fixture-' + 'local-value';
  const cwd = path.join(home, literal);
  fs.mkdirSync(cwd);
  const env = path.join(cwd, '.env.local');
  unreadable(env);
  const line = { ...q, cwd, gitBranch: 'test/' + literal, message: { role: 'user', content: 'example ' + literal } };
  fs.writeFileSync(file, JSON.stringify(line) + '\n');
  const first = await upload(fake, { machineId: 'm1' });
  assert.match(first.failed[0]?.error ?? '', /\.env/);
  assert.equal(first.failed[0]?.title, q.sessionId.slice(0, 8));
  assert.ok(!JSON.stringify(first.failed).includes(literal));
  assert.equal(fake.tables.sf_sessions.length, 0);
  assert.equal(fake.files.size, 0);

  fs.rmSync(env);
  fs.writeFileSync(env, 'VALUE=' + literal + '\nexport API_TOKEN="' + literal + '" # shared value\n');
  const sensitive = await upload(fake, { machineId: 'm1', transcripts: 'all' });
  assert.match(sensitive.failed[0]?.error ?? '', /working folder.*API_TOKEN/);
  assert.ok(!JSON.stringify(sensitive.failed).includes(literal));
  assert.equal(fake.tables.sf_sessions.length, 0);
  assert.equal(fake.files.size, 0);

  fs.writeFileSync(env, 'VALUE=' + literal + '\n');
  await sync(undefined, 'm1', 'all');
  assert.equal(fake.tables.sf_sessions.length, 1);
  const meta = JSON.parse(fake.tables.sf_sessions[0].meta.slice(3));
  assert.equal(meta.cwd, cwd);
  // The folder's own name, which its path shows, is no secret once no secret-looking variable has it.
  assert.equal(meta.gitBranch, 'test/' + literal);
});

test('a shell secret or known key format in the folder prevents upload', async () => {
  process.env.FIXTURE_TOKEN = 'shell-placeholder';
  try {
    for (const name of [process.env.FIXTURE_TOKEN, 'AKIA' + 'X'.repeat(16)]) {
      const { fake, q, file } = fixture();
      fs.writeFileSync(file, JSON.stringify({ ...q, cwd: path.join(home, name) }) + '\n');
      const r = await upload(fake, { machineId: 'm1' });
      assert.match(r.failed[0]?.error ?? '', /working folder.*secret/);
      assert.equal(fake.tables.sf_sessions.length, 0);
    }
  } finally {
    delete process.env.FIXTURE_TOKEN;
  }
});

test('ordinary .env values preserve the exact sf:Path and sf:Repo used for team policies', async () => {
  const { fake, sync, q } = fixture();
  const cwd = path.join(home, 'development', 'secret-billing');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, '.env'), 'NODE_ENV=development\nCOMPOSE_PROJECT_NAME=secret-billing\n');
  await sync([{ ...q, cwd, message: { role: 'user', content: 'development secret-billing' } }]);
  const meta = JSON.parse(fake.tables.sf_sessions[0].meta.slice(3));
  assert.equal(meta.cwd, cwd);
  assert.equal(path.basename(meta.cwd), 'secret-billing');
  assert.equal(JSON.parse(fake.tables.sf_messages[0].body.slice(3)).text, '[REDACTED:env_value] secret-billing');
});

test('ordinary shell and .env names keep the exact team path but their values still disappear from text', async () => {
  const { fake, q, sync, messages } = fixture();
  const owner = 'example-user';
  const prefix = path.join('github.com', 'acme');
  const cwd = path.join(home, owner, prefix, 'api-keycloak');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(cwd, '.env'), 'KEYCLOAK_REALM=api-keycloak\n');
  process.env.GIT_AUTHOR_NAME = owner;
  process.env.GOPRIVATE = prefix;
  try {
    await sync([{ ...q, cwd, message: { role: 'user', content: [owner, prefix, 'api-keycloak'].join(' ') } }]);
    assert.equal(JSON.parse(fake.tables.sf_sessions[0].meta.slice(3)).cwd, cwd);
    assert.deepEqual(messages(), [Array(3).fill('[REDACTED:env_value]').join(' ')]);
  } finally {
    delete process.env.GIT_AUTHOR_NAME;
    delete process.env.GOPRIVATE;
  }
});

test('a blocked upload identifies the variable without exposing its value', async () => {
  for (const name of ['DB_PASSWORD', 'PGPASSWORD', 'NEXTAUTH_SECRET', 'API_KEYS2', 'HTTP_AUTH']) {
    const { fake, file, q } = fixture();
    const value = 'billing-service';
    const cwd = path.join(home, value);
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, '.env'), name + '=' + value + '\n');
    fs.writeFileSync(file, JSON.stringify({ ...q, cwd }) + '\n');
    const r = await upload(fake, { machineId: 'm1', transcripts: 'all' });
    assert.ok(r.failed[0]?.error.includes(name), name);
    assert.ok(!JSON.stringify(r.failed).includes(value));
    assert.equal(fake.tables.sf_sessions.length, 0);
    assert.equal(fake.files.size, 0);
  }
});

test('a dangling .env link does not block sync or skip the remaining settings', { skip: process.platform === 'win32' }, async () => {
  const { fake, sync, q } = fixture();
  fs.symlinkSync('missing-shared-file', path.join(home, '.env'));
  fs.writeFileSync(path.join(home, '.env.local'), 'VALUE=fixture-value\n');
  await sync([{ ...q, message: { role: 'user', content: 'fixture-value' } }]);
  assert.equal(JSON.parse(fake.tables.sf_messages[0].body.slice(3)).text, '[REDACTED:env_value]');
});
