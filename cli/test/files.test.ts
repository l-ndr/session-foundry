import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

/**
 * Documents sessions write (cli/native/src/files.rs) go up with the upload,
 * redacted, and sf files reads them back (cli/src/sync/files.ts). Code, secrets,
 * binaries and big files stay on the machine.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-files-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { prune } = await import('../src/sync/engine.js');
const { cloudId } = await import('../src/util.js');
const { nativeCheck } = await import('../src/sync/daemon.js');
const { sessionFiles, recentFiles, findFile, fileText } = await import('../src/sync/files.js');
const { listSessions } = await import('../src/catalog.js');
const { upload, serve } = await import('./upload.js');
const { fakeSupabase } = await import('./fake-supabase.js');

setSecret('refresh-token', 'rt');
const skip = !nativeCheck() && 'not built; npm run native';
const home = process.env.SF_HOME_OVERRIDE!;
const work = path.join(tmp, 'work');
// Built here so secret scanners don't flag the repo.
const ghToken = 'ghp' + '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8xx';

const line = (o: object) => JSON.stringify(o) + '\n';
const base = { sessionId: 'f1', cwd: work, version: '2.1.346', isSidechain: false, userType: 'external' };
const write = (id: string, file: string, n: number) =>
  line({ ...base, type: 'assistant', uuid: `a${n}`, timestamp: `2026-12-01T09:00:0${n}.000Z`, message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name: 'Write', input: { file_path: file, content: '...' } }] } }) +
  line({ ...base, type: 'user', uuid: `u${n}`, timestamp: `2026-12-01T09:00:0${n}.500Z`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'File created' }] } });

function setup() {
  mkdirSync(path.join(work, 'docs'), { recursive: true });
  mkdirSync(path.join(work, 'src'), { recursive: true });
  writeFileSync(path.join(work, 'docs', 'spec.md'), `# Spec\n\nUse ${ghToken} to deploy.\n`);
  writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(path.join(work, '.env.md'), 'not for the cloud\n');
  writeFileSync(path.join(work, 'big.md'), 'x'.repeat(1_100_000));
  writeFileSync(path.join(work, 'blob.txt'), Buffer.from([0x41, 0, 0x42]));
  const dir = path.join(home, '.claude', 'projects', '-work');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, '6a1d9f00-0000-4000-8000-00000000f11e.jsonl');
  writeFileSync(
    file,
    line({ ...base, type: 'user', uuid: 'u0', parentUuid: null, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: 'write the spec' } }) +
      write('t1', path.join(work, 'docs', 'spec.md'), 1) +
      write('t2', path.join(work, 'src', 'a.ts'), 2) +
      write('t3', path.join(work, '.env.md'), 3) +
      write('t4', path.join(work, 'big.md'), 4) +
      write('t5', path.join(work, 'blob.txt'), 5) +
      line({ ...base, type: 'assistant', uuid: 'a9', timestamp: '2026-12-01T09:00:09.000Z', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Spec written.' }] } }),
  );
  const old = new Date(Date.now() - 3600_000);
  utimesSync(file, old, old);
  return file;
}

test('file lists respect a smaller project row limit even when reading pages concurrently', async () => {
  const fake = fakeSupabase(2);
  const sb = new Supabase({ url: 'http://localhost', anonKey: 'anon' }, fake.impl);
  const rows = Array.from({ length: 13 }, (_, i) => ({ session_id: 'demo', id: String(i).padStart(2, '0') }));
  fake.tables.sf_files.push(...rows);
  assert.deepEqual(await sessionFiles(sb, 'demo'), rows);
  assert.deepEqual(await recentFiles(sb, 7), rows.slice(0, 7));
});

test('file lists page past 1000 rows, break ties consistently and honor -n', async () => {
  const fake = fakeSupabase();
  const sb = new Supabase({ url: 'http://localhost', anonKey: 'anon' }, fake.impl);
  for (let i = 1005; i > 0; i--) {
    const id = String(i).padStart(4, '0');
    fake.tables.sf_files.push({ session_id: 'demo', id, path: id, updated_at: '2026-01-01' });
  }
  const all = await sessionFiles(sb, 'demo');
  assert.equal(all.length, 1005);
  assert.equal(findFile(all, '1005').path, '1005');
  const recent = await recentFiles(sb, 1002);
  assert.deepEqual(recent, all.slice(0, 1002));
  const last = new URL(fake.requests.at(-1)!.url, 'http://localhost').searchParams;
  assert.equal(last.get('offset'), '1000');
  assert.equal(last.get('limit'), '2');
});

test('documents a session wrote go up redacted; code, secrets, binaries and big files do not', { skip }, async () => {
  const transcript = setup();
  const fake = fakeSupabase();
  const r = await upload(fake, { machineId: 'm-1', transcripts: 'off' });
  assert.equal(r.sessions, 1);
  assert.equal(r.files, 1);
  assert.deepEqual(fake.tables.sf_files.map((f) => f.path), ['docs/spec.md']);
  const e = listSessions().find((s) => s.path === transcript)!;
  const id = cloudId('m-1', 'claude', e.account, e.nativeId);
  assert.equal(fake.tables.sf_files[0].session_id, id);
  const stored = [...fake.files.keys()];
  assert.deepEqual(stored.map((k) => k.replace(/[0-9a-f]{32}$/, '<name>')), [`user-1/${id}/files/<name>`], 'only the document, and no transcript');

  // sf files reads it back, redacted.
  const sb = new Supabase({ url: (await serve(fake)).url, anonKey: 'anon' }, fetch);
  const rows = await sessionFiles(sb, id);
  assert.equal(rows.length, 1);
  assert.equal((await recentFiles(sb, 10)).length, 1);
  const text = await fileText(sb, findFile(rows, 'spec.md'));
  assert.match(text, /^# Spec/);
  assert.ok(text.includes('[REDACTED:github_token]'));
  assert.ok(!text.includes('ghp_a1B2'));
  assert.throws(() => findFile(rows, 'nope.md'), /No file "nope.md"/);

  // Nothing changed: nothing goes up again.
  const before = fake.requests.length;
  const again = await upload(fake, { machineId: 'm-1', transcripts: 'off' });
  assert.equal(again.files ?? 0, 0);
  assert.ok(fake.requests.slice(before).every((q) => !/sf_files|storage\/v1\/object\/sf-traces\//.test(q.url)));

  // The agent edits the spec: the new text replaces the old copy.
  writeFileSync(path.join(work, 'docs', 'spec.md'), '# Spec v2\n');
  const old = stored[0];
  appendFileSync(transcript, write('t6', path.join(work, 'docs', 'spec.md'), 6));
  const edited = await upload(fake, { machineId: 'm-1', transcripts: 'off' });
  assert.equal(edited.files, 1);
  assert.ok(!fake.files.has(old), 'the old copy is deleted');
  assert.equal(fake.files.size, 1);
  assert.equal(await fileText(sb, (await sessionFiles(sb, id))[0]), '# Spec v2\n');

  // It grows past the limit: the copy stays, and the next one that fits replaces it.
  const v2 = [...fake.files.keys()][0];
  writeFileSync(path.join(work, 'docs', 'spec.md'), 'x'.repeat(1_100_000));
  appendFileSync(transcript, write('t7', path.join(work, 'docs', 'spec.md'), 7));
  assert.equal((await upload(fake, { machineId: 'm-1', transcripts: 'off' })).files ?? 0, 0);
  assert.deepEqual([...fake.files.keys()], [v2]);
  writeFileSync(path.join(work, 'docs', 'spec.md'), '# Spec v3\n');
  appendFileSync(transcript, write('t8', path.join(work, 'docs', 'spec.md'), 8));
  assert.equal((await upload(fake, { machineId: 'm-1', transcripts: 'off' })).files, 1);
  assert.ok(!fake.files.has(v2));
  assert.equal(fake.files.size, 1);

  // Redacted by newer rules, everything goes up again, and the copy made by the old ones goes.
  const stateFile = path.join(process.env.SF_STATE_DIR!, 'files-state.json');
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  const [folder, v3] = [[...fake.files.keys()][0].replace(/[^/]+$/, ''), [...fake.files.keys()][0]];
  fake.files.set(`${folder}older`, fake.files.get(v3)!);
  saved[transcript].v = 'before';
  for (const p of Object.values<any>(saved[transcript].paths)) if (p.name) p.name = 'older';
  writeFileSync(stateFile, JSON.stringify(saved));
  assert.equal((await upload(fake, { machineId: 'm-1', transcripts: 'off' })).files, 1);
  assert.deepEqual([...fake.files.keys()], [v3]);

  // Signed in as another machine (after a revoke, or in another project): there, none of it is up yet.
  assert.equal((await upload(fake, { machineId: 'm-2', transcripts: 'off' })).files, 1);
  assert.deepEqual(fake.tables.sf_files.map((f) => f.session_id), [id, cloudId('m-2', 'claude', e.account, e.nativeId)]);
  fake.files.delete([...fake.files.keys()].find((k) => k !== v3)!);

  // Pruning transcripts leaves a session's documents alone.
  await prune(sb);
  assert.equal(fake.files.size, 1);
});

test('upload.files off keeps documents on the machine', { skip }, async () => {
  const fake = fakeSupabase();
  process.env.SF_STATE_DIR = path.join(tmp, 'state-off');
  setSecret('refresh-token', 'rt');
  const { url } = await serve(fake);
  mkdirSync(process.env.SF_STATE_DIR, { recursive: true });
  writeFileSync(path.join(process.env.SF_STATE_DIR, 'supabase.json'), JSON.stringify({ url, anonKey: 'anon', machineId: 'm-2', upload: { files: 'off' } }));
  const { nativePush } = await import('../src/sync/engine.js');
  const r = await nativePush({});
  assert.ok(r.sessions >= 1);
  assert.equal(fake.tables.sf_files.length, 0);
  process.env.SF_STATE_DIR = path.join(tmp, 'state');
});
