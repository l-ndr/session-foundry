import { brotliCompressSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { appendFileSync, rmSync, cpSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-sync-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { deriveKeys, decryptText, encryptText, newContentKey, newRecoveryCode, readBlob, unwrapKey, wrapKey } = await import('../src/sync/crypto.js');
const { redact } = await import('../src/sync/redact.js');
/** Whether redaction leaves this token alone (the long random-token rule). */
/** One transcript value, redacted. */
const red1 = (v: unknown) => redact([v])[0];
const keptWhole = (tok: string) => redact([`x ${tok} y`])[0] === `x ${tok} y`;
const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { pull, remoteMessages, remoteSessions } = await import('../src/sync/engine.js');
const { upload: send, slimLine } = await import('./upload.js');
const { cloudSearch } = await import('../src/sync/search.js');
const found = async (sb: any, text: string) => new Set((await cloudSearch(sb.api, text)).hits.map((h) => h.session));
const { listSessions } = await import('../src/catalog.js');
const { readClaudeSession } = await import('../src/agents/claude.js');
const { asked } = await import('./fake-api.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const FAST = { N: 1024, r: 8, p: 1 };

test('key wrapping: right secret unwraps, wrong one fails', () => {
  const key = newContentKey();
  const w = wrapKey(key, 'correct horse battery', FAST);
  assert.deepEqual(unwrapKey(w, 'correct horse battery'), key);
  assert.throws(() => unwrapKey(w, 'wrong'), /does not open the key/);
  const code = newRecoveryCode();
  assert.match(code, /^([A-Z2-9]{5}-){5}[A-Z2-9]{5}$/);
});

test('records are bound to their place and need the key', () => {
  const keys = deriveKeys(newContentKey());
  const c = encryptText(keys, 'secret text', 's1:0');
  assert.ok(c.startsWith('e1.') && !c.includes('secret'));
  assert.equal(decryptText(keys, c, 's1:0'), 'secret text');
  assert.throws(() => decryptText(keys, c, 's1:1'));
  assert.throws(() => decryptText(deriveKeys(newContentKey()), c, 's1:0'));
});

test('redaction: known formats, env values, .env files, entropy; JSON stays valid', () => {
  const dir = mkdtempSync(path.join(tmp, 'repo-'));
  const env = { MY_API_TOKEN: 'tok-value-12345678', HOME: '/home/x' };
  writeFileSync(path.join(dir, '.env'), 'DB_URL="postgres://u:pw-in-env-file@db/x"\nDEBUG=true\n');
  const ghp = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  const input = [
    `key ${'AKIA' + 'ABCDEFGHIJKLMNOP'} and ${ghp}`,
    'export OPENAI_API_KEY=' + 'sk-' + 'proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD',
    'value tok-value-12345678 leaked',
    'postgres://u:pw-in-env-file@db/x',
    'password: hunter2hunter2',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----',
    'random Zx8Kq2Lm9Vb4Nc7Xw1Rt6Yp3Hs5Gd0Fj',
    'commit 4f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6 and path src/components/LoginForm.tsx',
  ].join('\n');
  const [out] = redact([input], { cwd: dir, env });
  for (const leaked of ['AKIA' + 'ABCDEFGHIJKLMNOP', ghp, 'sk-proj-abc', 'tok-value-12345678', 'pw-in-env-file', 'hunter2hunter2', 'MIIabc', 'Zx8Kq2Lm9Vb4Nc7Xw1Rt6Yp3Hs5Gd0Fj']) {
    assert.ok(!out.includes(leaked), `leaked ${leaked}\n${out}`);
  }
  assert.ok(out.includes('4f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6'), 'commit ids stay');
  assert.ok(out.includes('src/components/LoginForm.tsx'), 'paths stay');
  // A private key without its end, as head or shortened output leaves it, with real line breaks or written ones.
  const body = ['MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7', 'q1w2e3r4t5y6u7i8o9p0a1s2d3f4g5h6j7k8l9z0x1c2v3b4n5m6', 'Zz9Yy8Xx7Ww6Vv5Uu4'];
  for (const nl of ['\n', '\r\n', '\\n']) {
    const [cut] = redact([['-----BEGIN PRIVATE KEY-----', ...body].join(nl) + `${nl}... 20 more lines`]);
    assert.equal(cut, `[REDACTED:private_key]${nl}... 20 more lines`);
  }
  // A value named as a secret in structured data, and a known one as it is written inside a string of JSON.
  writeFileSync(path.join(dir, '.env'), String.raw`ODD='ab"c\defgh'`);
  const args = JSON.stringify({ cmd: `echo ${JSON.stringify('ab"c\\defgh')}` });
  const [call] = redact([{ input: { password: 'hunter2hunter2', max_tokens: 1000 }, arguments: args }], { cwd: dir }) as any[];
  assert.deepEqual(call.input, { password: '[REDACTED:secret_assignment]', max_tokens: 1000 });
  assert.equal(JSON.parse(call.arguments).cmd, 'echo "[REDACTED:env_value]"');
  const prose = 'a file that starts with -----BEGIN PRIVATE KEY----- is a key';
  assert.deepEqual(redact([prose]), [prose]);
  const line = JSON.stringify({ message: { content: `a "quoted" ${ghp}` } });
  const red = JSON.stringify(redact([JSON.parse(line)])[0]);
  assert.ok(!red.includes(ghp));
  assert.ok(red.includes('a \\"quoted\\"'));
  assert.ok(keptWhole('3f2a1b4c-0000-4000-8000-1234567890ab'), 'uuids stay');
});

test('slimLine keeps attachment skeletons only', () => {
  const big = JSON.stringify({ type: 'attachment', uuid: 'u', parentUuid: 'p', attachment: { type: 'prompt_snapshot', systemPrompt: ['x'.repeat(5000)] } });
  const slim = JSON.parse(slimLine('claude', big));
  assert.deepEqual(slim, { parentUuid: 'p', type: 'attachment', uuid: 'u', attachment: { type: 'prompt_snapshot' } });
});

test('push stores the conversation in the database and the transcript as files; pull restores it', async () => {
  const home = process.env.SF_HOME_OVERRIDE!;
  const proj = path.join(home, '.claude', 'projects', '-home-dev-acme-app');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
  cpSync(path.join(FIX, '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl'), file);
  appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'zz', parentUuid: '00000000-0000-4000-8000-000000000013', message: { role: 'user', content: 'my token, which must never reach the cloud, not even the half before the cut: ' + 'ghp' + '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8xx' }, sessionId: 'x', timestamp: '2026-12-01T09:00:13.000Z' }) + '\n');
  const old = new Date(Date.now() - 3600_000);
  utimesSync(file, old, old);

  setSecret('refresh-token', 'rt');
  const fake = fakeSupabase();
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);

  const entries = listSessions();
  assert.equal(entries.length, 1);
  const dry = await send(fake, { entries, machineId: 'm-1', dryRun: true });
  assert.equal(dry.pending, 1);
  assert.equal(fake.requests.length, 0);

  const r1 = await send(fake, { entries, machineId: 'm-1' });
  assert.equal(r1.sessions, 1);
  const total = readFileSync(file, 'utf8').trim().split('\n').length;
  assert.equal(r1.lines, total);
  assert.equal(fake.files.size, 1);
  assert.match([...fake.files.keys()][0], /^user-1\/[0-9a-f]{32}\/000000-[0-9a-f]{12}$/);
  const everything = JSON.stringify(fake.tables) + [...fake.files.values()].map((b) => b.toString('latin1')).join('');
  // Content is stored readable so Supabase can search it; secrets are redacted first.
  assert.ok(JSON.stringify(fake.tables).includes('login bug'), 'records are readable');
  // Not even its first half, where the last message is cut for the list.
  assert.ok(!everything.includes('ghp_a1'), 'Supabase saw the token');
  assert.match(everything, /half before the cut: \[REDACTED/);
  assert.ok(fake.tables.sf_messages.every((m: any) => m.body.startsWith('p1.')));
  assert.ok([...fake.files.values()].every((b) => b.subarray(0, 3).toString() === 'c0.'));

  // Nothing changed: nothing uploaded.
  const before = fake.requests.length;
  const r2 = await send(fake, { machineId: 'm-1' });
  assert.equal(r2.sessions, 0);
  assert.equal(fake.requests.length, before);

  // One appended line: the partly filled file is replaced, and one message added.
  const firstFile = [...fake.files.keys()][0];
  const messages = fake.tables.sf_messages.length;
  appendFileSync(file, JSON.stringify({ parentUuid: 'zz', type: 'user', uuid: 'n1', message: { role: 'user', content: 'thanks, also add a test' }, sessionId: 'x', timestamp: '2026-12-01T09:01:00.000Z' }) + '\n');
  utimesSync(file, old, new Date(old.getTime() + 1000));
  const r3 = await send(fake, { machineId: 'm-1' });
  assert.equal(r3.lines, 1);
  assert.equal(fake.files.size, 1);
  assert.ok(!fake.files.has(firstFile));
  assert.equal(fake.tables.sf_messages.length, messages + 1);

  // Another machine sees it, can search it, and can pull it back.
  const remote = await remoteSessions(sb.api, 'm-2');
  assert.equal(remote.length, 1);
  assert.equal(remote[0].title, "Fix the login bug: users with a + in their email can't sign in");
  const hits = await found(sb, 'also test');
  assert.ok(hits.has(remote[0].remoteId!));
  // Without downloading: every input, and one final reply per input.
  const brief = (await remoteMessages(sb.api, remote[0])).events as any[];
  assert.ok(brief.every((m) => m.kind === 'message'));
  assert.equal(brief.at(-1).text, 'thanks, also add a test');
  assert.ok(brief.some((m) => m.role === 'assistant'));
  assert.ok(brief.every((m, i) => m.role === 'user' || brief[i - 1]?.role === 'user'));
  assert.equal((await found(sb, 'nonexistentword')).size, 0);
  const beforePull = fake.requests.length;
  for (const chunks of ['p1.["good","../bad"]', 'p1.{}', 'p1.bad-json', 'p1.[null]']) {
    await assert.rejects(pull(sb.api, remote[0], { chunks }), /Invalid transcript list/);
  }
  assert.ok(!fake.requests.slice(beforePull).some((r) => r.url.startsWith('/storage/')));
  const [pulled, other] = await Promise.all([pull(sb.api, remote[0]), pull(sb.api, remote[0])]);
  assert.equal(other, pulled);
  assert.equal(path.basename(pulled), '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
  const back = readClaudeSession(pulled);
  const orig = readClaudeSession(file);
  assert.deepEqual(back.events.length, orig.events.length);
  assert.ok(!readFileSync(pulled, 'utf8').includes('ghp_a1B2'), 'secret stayed redacted');
  assert.ok(readFileSync(pulled, 'utf8').includes('[REDACTED:github_token]'));
});

test('redaction leaves provider-signed blobs alone and drops signed thinking that held a secret', () => {
  const tok = 'ghp' + '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  const sig = 'EqQBCkgIARABGAIiQJ7xZ2kLm9Vb4Nc7Xw1Rt6Yp3Hs5Gd0FjQ8';
  const clean = { type: 'thinking', thinking: 'plan the fix', signature: sig };
  assert.deepEqual(red1(clean), clean);
  const dirty = red1({ type: 'thinking', thinking: `use ${tok}`, signature: sig }) as any;
  assert.equal(dirty.type, 'text');
  assert.ok(!JSON.stringify(dirty).includes(tok));
  const reasoning = { type: 'reasoning', encrypted_content: 'gAAAAABnZx8Kq2Lm9Vb4Nc7Xw1Rt6Yp3Hs5Gd0Fj', summary: [] };
  assert.deepEqual(red1(reasoning), reasoning);
});

test('redaction keeps only the media whole, never the fields beside it, and redacted thinking stays intact', () => {
  const tok = 'ghp' + '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  const data = Array.from({ length: 20 }, () => 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ').join('+Q9/');
  const media = red1({ type: 'base64', media_type: 'image/png', data, note: tok }) as any;
  assert.equal(media.data, data);
  assert.ok(!JSON.stringify(media).includes(tok), 'a field beside base64 data is redacted');
  const img = red1({ type: 'input_image', image_url: `data:image/png;base64,${data}`, detail: tok }) as any;
  assert.equal(img.image_url, `data:image/png;base64,${data}`);
  assert.ok(!JSON.stringify(img).includes(tok), 'a field beside a data URL is redacted');
  // Claude's redacted thinking is encrypted by Anthropic and refused on resume if changed.
  const redacted = { type: 'redacted_thinking', data };
  assert.deepEqual(red1(redacted), redacted);
  // "signature" is only left alone inside a thinking block.
  assert.ok(!JSON.stringify(red1({ signature: tok })).includes(tok));
});

test('a damaged content key counts as not signed in', async () => {
  const { loadKeys } = await import('../src/sync/connect.js');
  const { setSecret, getSecret, deleteSecret } = await import('../src/sync/credstore.js');
  const was = getSecret('content-key');
  for (const bad of ['not base64!!', Buffer.alloc(16).toString('base64'), 'plain', '']) {
    if (bad) setSecret('content-key', bad);
    else deleteSecret('content-key');
    assert.equal(loadKeys(), undefined, `refused: ${JSON.stringify(bad)}`);
  }
  setSecret('content-key', Buffer.alloc(32, 7).toString('base64'));
  assert.ok(loadKeys());
  if (was) setSecret('content-key', was);
  else deleteSecret('content-key');
});

test('redaction leaves base64 images and documents whole, and still redacts the text around them', () => {
  const tok = 'ghp' + '_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
  // Pieces between + and / look random enough for the long-token rule.
  const data = Array.from({ length: 50 }, () => 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ').join('+Q9/');
  const claude = { type: 'tool_result', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }, { type: 'text', text: tok }] };
  const out = red1(claude) as any;
  assert.equal(out.content[0].source.data, data);
  assert.ok(!JSON.stringify(out).includes(tok));
  const pdf = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  assert.deepEqual(red1(pdf), pdf);
  const codex = { type: 'input_image', image_url: `data:image/jpeg;base64,${data}` };
  assert.deepEqual(red1(codex), codex);
  // Text that only looks like a data URL is still redacted.
  assert.ok(!JSON.stringify(red1({ type: 'input_image', image_url: `data:image/png;base64,x ${tok}` })).includes(tok));
  assert.ok(keptWhole('AbCdEf0123456789abcdef0123456789AbCdEf'), 'mixed-case hex');
  assert.ok(!keptWhole('Zx8Kq2Lm9Vb4Nc7Xw1Rt6Yp3Hs5Gd0Fj'));
});

test('recovery codes match however they are typed', async () => {
  const { normalizeRecovery } = await import('../src/sync/signin.js');
  const code = 'ABCDE-FGHJK-MNPQR-STVWX-YZ234-56789';
  assert.equal(normalizeRecovery(code), code);
  assert.equal(normalizeRecovery('abcde fghjk mnpqr stvwx yz234 56789'), code);
  assert.equal(normalizeRecovery('ABCDEFGHJKMNPQRSTVWXYZ23456789'), code);
});

test('a session continued on another machine still resolves by id here', async () => {
  const { resolveSession, assignShortIds } = await import('../src/catalog.js');
  const base = { agent: 'claude' as const, nativeId: 'same-id', account: 'me', updatedAt: '2026-12-01', sizeBytes: 1 };
  const entries = assignShortIds([
    { ...base, path: '/local.jsonl' },
    { ...base, path: 'remote:r1', machine: 'mini', remoteId: 'r1' },
  ]);
  assert.notEqual(entries[0].id, entries[1].id);
  assert.ok(entries[0].id.length <= 5);
  assert.equal(resolveSession(entries, 'same-id').path, '/local.jsonl');
});

test('push never clears a deletion made on another machine', async () => {
  const fake = fakeSupabase();
  rmSync(path.join(process.env.SF_STATE_DIR!, 'sync-state.json'), { force: true });
  await send(fake, { machineId: 'm-9' });
  const sessionWrites = fake.requests.filter((r) => r.url.endsWith('/store_write'));
  assert.ok(sessionWrites.length > 0);
  for (const w of sessionWrites) for (const s of w.body.sessions) assert.ok(!('deleted_at' in s.record));
});

test('sign-in by the link in a default Supabase email, opened or not', async () => {
  const calls: any[] = [];
  const impl = (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: { id: 'u1' } }), { status: 200 });
  }) as any;
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl);
  const user = await sb.verifyLink('https://abc.supabase.co/auth/v1/verify?token=abc123hash&type=signup&redirect_to=http://localhost:3000');
  assert.equal(user?.id, 'u1');
  assert.equal(calls[0].url, 'https://abc.supabase.co/auth/v1/verify');
  assert.deepEqual(calls[0].body, { token_hash: 'abc123hash', type: 'signup' });

  // Opened in a browser already: the redirect carries the session in its fragment.
  calls.length = 0;
  await new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl).verifyLink(
    'http://localhost:3000/#access_token=at2&expires_in=3600&refresh_token=rt2&token_type=bearer&type=magiclink',
  );
  assert.equal(calls.length, 0);
  await assert.rejects(
    new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl).verifyLink('http://localhost:3000/#error=access_denied&error_description=Email+link+is+invalid+or+has+expired'),
    /invalid or has expired/,
  );
  await assert.rejects(new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl).verifyLink('https://example.com/'), /doesn't look like/);
});

test('long records are compressed before encryption, and older records still read', () => {
  const keys = deriveKeys(newContentKey());
  const text = JSON.stringify({ type: 'user', message: { content: 'the same words again '.repeat(200) } });
  const c = encryptText(keys, text, 's:1');
  assert.ok(c.startsWith('e2.') && c.length < text.length / 2);
  assert.equal(decryptText(keys, c, 's:1'), text);
  assert.throws(() => decryptText(keys, c, 's:2'));
  assert.ok(encryptText(keys, 'short', 's:1').startsWith('e1.'));
  assert.throws(() => decryptText(keys, 'e9.xyz', 's:1'), /newer sf/);
});

test("slimLine keeps only the skeleton of Claude's API request records", () => {
  const blob = JSON.stringify({ type: 'api-request-blob', sessionId: 's', hash: 'h', message: { content: 'x'.repeat(5000) } });
  assert.deepEqual(JSON.parse(slimLine('claude', blob)), { type: 'api-request-blob', sessionId: 's', hash: 'h' });
  const flow = JSON.stringify({ type: 'data-flow-records', v: '1', sessionId: 's', records: ['x'.repeat(100)] });
  assert.deepEqual(JSON.parse(slimLine('claude', flow)), { type: 'data-flow-records', sessionId: 's' });
  const msg = JSON.stringify({ type: 'user', message: { content: 'the type "api-request" in text stays' } });
  assert.equal(slimLine('claude', msg), msg);
});

test('a session the database refuses is reported, and the others still upload', async () => {
  const home = process.env.SF_HOME_OVERRIDE!;
  const dir = path.join(home, '.claude', 'projects', '-tmp-other');
  mkdirSync(dir, { recursive: true });
  for (const id of ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-000000000002']) {
    const line = { type: 'user', uuid: id, parentUuid: null, cwd: '/tmp/other', sessionId: id, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: `hello ${id}` } };
    writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(line) + '\n');
  }
  const fake = fakeSupabase();
  const real = fake.impl;
  fake.impl = (async (url: any, init: any) => {
    // Both go up in one request, whose answer says which one was refused.
    if (!String(url).endsWith('/store_write')) return real(url, init);
    const { sessions } = JSON.parse(init.body);
    const bad = sessions.filter((s: any) => JSON.stringify(s.messages ?? []).includes('hello aaaaaaaa-0000-4000-8000-000000000001'));
    const out = await (await real(url, { ...init, body: JSON.stringify({ sessions: sessions.filter((s: any) => !bad.includes(s)) }) })).json();
    return new Response(JSON.stringify({ ...out, failed: bad.map((s: any) => ({ id: s.record.id, code: 'invalid', message: 'value too long' })) }), { status: 200 });
  }) as any;
  setSecret('refresh-token', 'rt');
  const entries = listSessions().filter((e) => e.cwd === '/tmp/other');
  assert.equal(entries.length, 2);
  const r = await send(fake, { entries, machineId: 'm-1' });
  assert.equal(r.sessions, 1);
  assert.equal(r.failed.length, 1);
  assert.match(r.failed[0].error, /value too long/);
  assert.deepEqual(fake.tables.sf_messages.map((m: any) => JSON.parse(m.body.slice(3)).text), ['hello aaaaaaaa-0000-4000-8000-000000000002']);
});

test('many new sessions go up in a few requests, not a few for each', async () => {
  const dir = path.join(process.env.SF_HOME_OVERRIDE!, '.claude', 'projects', '-tmp-many');
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 60; i++) {
    const id = `bbbbbbbb-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const line = { type: 'user', uuid: id, parentUuid: null, cwd: '/tmp/many', sessionId: id, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: `hello ${i}` } };
    writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(line) + '\n');
  }
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const entries = listSessions().filter((e) => e.cwd === '/tmp/many');
  const r = await send(fake, { entries, machineId: 'm-1', transcripts: 'off' });
  assert.deepEqual([r.sessions, r.failed.length], [60, 0]);
  assert.equal(fake.tables.sf_sessions.length, 60);
  assert.equal(fake.tables.sf_messages.length, 60);
  assert.equal(fake.requests.filter((q) => q.url.endsWith('/store_write')).length, 2, 'two lots of sessions');
  assert.equal((await send(fake, { entries, machineId: 'm-1', transcripts: 'off' })).sessions, 0, 'all up to date');
});

test("slimLine drops Claude's duplicate toolUseResult and nothing else", async () => {
  const result = {
    type: 'user',
    uuid: 'u',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: 'out' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(5000) } }] }] },
    toolUseResult: { stdout: 'out', file: { content: 'x'.repeat(10_000) } },
  };
  const line = JSON.stringify(result);
  const plain = JSON.parse(slimLine('claude', line));
  assert.equal(plain.toolUseResult, undefined);
  assert.deepEqual(plain.message, result.message);

  const codexOut = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c', output: 'L'.repeat(60_000) } });
  assert.equal(slimLine('codex', codexOut), codexOut);
});

/** A Claude transcript in its own project folder, and what's needed to sync it. */
function project(name: string) {
  const dir = path.join(process.env.SF_HOME_OVERRIDE!, '.claude', 'projects', `-tmp-${name}`);
  mkdirSync(dir, { recursive: true });
  const id = `cccccccc-0000-4000-8000-${Buffer.from(name).toString('hex').padStart(12, '0').slice(-12)}`;
  const file = path.join(dir, `${id}.jsonl`);
  let n = 0;
  const line = (role: 'user' | 'assistant', text: string, extra: object = {}) => {
    const parentUuid = n ? `u${n - 1}` : null;
    return JSON.stringify({ type: role, uuid: `u${n++}`, parentUuid, cwd: `/tmp/${name}`, sessionId: id, timestamp: '2026-12-01T09:00:00.000Z', message: { role, content: role === 'user' ? text : [{ type: 'text', text }] }, ...extra }) + '\n';
  };
  setSecret('refresh-token', 'rt');
  const fake = fakeSupabase();
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  const sync = () => send(fake, { entries: listSessions().filter((e) => e.cwd === `/tmp/${name}`), machineId: 'm-1' });
  const remote = async () => (await remoteSessions(sb.api, 'm-2'))[0];
  return { file, line, fake, sb, sync, remote };
}

test('a session rewritten from the start replaces its files and messages', async () => {
  const p = project('shrink');
  writeFileSync(p.file, p.line('user', 'alpha') + p.line('user', 'bravo') + p.line('user', 'charlie'));
  await p.sync();
  assert.equal(p.fake.tables.sf_messages.length, 3);
  writeFileSync(p.file, p.line('user', 'zulu', { parentUuid: null }));
  await p.sync();
  assert.equal(p.fake.tables.sf_messages.length, 1);
  assert.equal(p.fake.files.size, 1);
  const id = p.fake.tables.sf_sessions[0].id;
  assert.ok((await found(p.sb, 'zulu')).has(id) && !(await found(p.sb, 'alpha')).has(id));
  const pulled = readFileSync(await pull(p.sb.api, await p.remote()), 'utf8');
  assert.equal(pulled, readFileSync(p.file, 'utf8'));
});

test('a long session is split into files, and growth only touches the last one', async () => {
  const p = project('long');
  // Random-looking enough to be distinct lines, plain enough not to be redacted.
  const big = (c: string) => p.line('assistant', `${c} `.repeat(500_000));
  writeFileSync(p.file, p.line('user', 'start') + Array.from({ length: 9 }, (_, i) => big(String(i))).join(''));
  await p.sync();
  const before = [...p.fake.files.keys()].sort();
  assert.equal(before.length, 3);
  appendFileSync(p.file, p.line('assistant', 'the end') + p.line('user', 'next question'));
  assert.equal((await p.sync()).lines, 2);
  const after = [...p.fake.files.keys()].sort();
  assert.deepEqual(after.slice(0, 2), before.slice(0, 2), 'full files stay');
  assert.equal(after.length, 3);
  assert.notEqual(after[2], before[2]);
  const brief = (await remoteMessages(p.sb.api, await p.remote())).events as any[];
  assert.deepEqual(brief.map((m) => m.text), ['start', 'the end', 'next question'], 'one final reply per input');
  assert.equal(readFileSync(await pull(p.sb.api, await p.remote()), 'utf8'), readFileSync(p.file, 'utf8'));
});

test('an upload that fails half way leaves the previous version readable and no stray files', async () => {
  const p = project('halfway');
  writeFileSync(p.file, p.line('user', 'first'));
  await p.sync();
  const was = readFileSync(p.file, 'utf8');
  appendFileSync(p.file, p.line('user', 'second'));
  const real = p.fake.impl;
  p.fake.impl = (async (url: any, init: any) =>
    String(url).endsWith('/store_write') ? new Response(JSON.stringify({ message: 'boom' }), { status: 500 }) : real(url, init)) as any;
  assert.equal((await p.sync()).failed.length, 1);
  p.fake.impl = real;
  assert.equal(p.fake.files.size, 1);
  assert.equal(readFileSync(await pull(p.sb.api, await p.remote()), 'utf8'), was);
  assert.equal((await p.sync()).sessions, 1, 'tried again');
  assert.equal(readFileSync(await pull(p.sb.api, await p.remote()), 'utf8'), readFileSync(p.file, 'utf8'));
});

test('a file replaced while the session downloads is found through the new list', async () => {
  const p = project('racing');
  writeFileSync(p.file, p.line('user', 'one'));
  await p.sync();
  const e = await p.remote();
  const real = p.fake.impl;
  let first = true;
  p.fake.impl = (async (url: any, init: any) => {
    if (first && String(url).includes('/get/')) {
      first = false;
      appendFileSync(p.file, p.line('user', 'two'));
      await p.sync();
    }
    return real(url, init);
  }) as any;
  assert.equal(readFileSync(await pull(p.sb.api, e), 'utf8'), readFileSync(p.file, 'utf8'));
});

test('push stops with instructions when an older sf set the project up, and when another sync runs', async () => {
  const p = project('refuse');
  writeFileSync(p.file, p.line('user', 'hi'));
  const lockFile = path.join(process.env.SF_STATE_DIR!, 'sync.lock');
  writeFileSync(lockFile, String(process.ppid));
  await assert.rejects(p.sync(), /already running/);
  writeFileSync(lockFile, '999999999'); // a sync that was killed
  const real = p.fake.impl;
  p.fake.impl = (async (url: any, init: any) =>
    String(url).endsWith('/store_write')
      ? new Response(JSON.stringify({ code: 'unsupported', message: 'There is no store_write here.' }), { status: 501 })
      : real(url, init)) as any;
  await assert.rejects(p.sync(), /run sf-setup/);
  p.fake.impl = real;
  assert.equal(p.fake.files.size, 0);
  assert.equal((await p.sync()).sessions, 1, 'the lock was released');
});

test('transcript files are compressed and readable', () => {
  const text = 'a transcript line with words\n'.repeat(1000);
  const b = Buffer.concat([Buffer.from('c0.'), brotliCompressSync(text)]);
  assert.ok(b.length < text.length / 10 && b.subarray(0, 3).toString() === 'c0.');
  assert.equal(readBlob(b), text);
  assert.throws(() => readBlob(Buffer.from('c9.xx')), /Unknown file format/);
});

test('a file that unpacks to more than sf writes is refused before it takes the memory', async () => {
  const { constants, createBrotliCompress } = await import('node:zlib');
  const { fileText } = await import('../src/sync/files.js');
  /** A few kilobytes that unpack to this many megabytes. */
  const packed = async (mb: number) => {
    const z = createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 1 } });
    const out: Buffer[] = [Buffer.from('c0.')];
    z.on('data', (c: Buffer) => out.push(c));
    const done = new Promise((ok) => z.on('end', ok));
    const blank = Buffer.alloc(1 << 20, ' ');
    for (let i = 0; i < mb; i++) if (!z.write(blank)) await new Promise((ok) => z.once('drain', ok));
    z.end();
    await done;
    return Buffer.concat(out);
  };
  // A transcript's file: 4 MB and a line, of a transcript of 100 MB at most.
  const huge = await packed(201);
  assert.ok(huge.length < 100_000, `${huge.length} bytes`);
  assert.throws(() => readBlob(huge), { message: 'A file in the cloud unpacks to more than 200 MB, which is more than sf writes, so it was not read.' });
  // A document is 1 MB at most when it goes up, so sf files takes far less.
  const big = await packed(21);
  const api = { files: async (_: string, _what: string, _names: string[], each: (d: Buffer) => void) => each(big) } as any;
  await assert.rejects(fileText(api, { id: 'f1', session_id: 's1', machine_id: 'm-1', path: 'docs/notes.md', name: 'n1', size_bytes: 10, updated_at: '2026-12-01T00:00:00Z' }), /unpacks to more than 20 MB/);
  assert.equal(readBlob(big).length, 21 << 20, 'a transcript line may be that long');
  // What is no such file fails as before.
  assert.throws(() => readBlob(Buffer.from('c0.not brotli')), (err: any) => !/unpacks/.test(err.message));
});

test('said: only what the person typed and what the agent answered', async () => {
  const { ADAPTERS } = await import('../src/agents/index.js');
  const said = (j: any) => ADAPTERS.claude.said(j)?.text;
  assert.equal(said({ type: 'user', message: { role: 'user', content: 'hello' } }), 'hello');
  assert.equal(said({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'hi' }] } }), 'hi');
  assert.equal(said({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } }), undefined);
  assert.equal(said({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'out' }] } }), undefined);
  assert.equal(said({ type: 'user', isMeta: true, message: { role: 'user', content: 'x' } }), undefined);
  assert.equal(said({ type: 'user', isSidechain: true, message: { role: 'user', content: 'x' } }), undefined);
  const codex = (role: string, type: string, text: string) => ADAPTERS.codex.said({ type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } });
  assert.equal(codex('user', 'input_text', 'fix it')?.text, 'fix it');
  assert.equal(codex('assistant', 'output_text', 'done')?.role, 'assistant');
  assert.equal(codex('developer', 'input_text', 'rules'), undefined);
});

test('a session over the size limit goes up without its transcript until the user allows it', async () => {
  const home = process.env.SF_HOME_OVERRIDE!;
  const dir = path.join(home, '.claude', 'projects', '-tmp-large');
  mkdirSync(dir, { recursive: true });
  const [small, big] = ['bbbbbbbb-0000-4000-8000-000000000001', 'bbbbbbbb-0000-4000-8000-000000000002'];
  for (const [id, n] of [[small, 10], [big, 5000]] as const) {
    const line = { type: 'user', uuid: id, parentUuid: null, cwd: '/tmp/large', sessionId: id, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: `hello large ${'x'.repeat(n)}` } };
    writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify(line) + '\n');
  }
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  const entries = () => listSessions().filter((e) => e.cwd === '/tmp/large');
  const bigPath = entries().find((e) => e.nativeId === big)!.path;
  const opts = (allow: string[] = []) => ({ entries: entries(), machineId: 'm-large', maxMB: 0.001, allow });
  const rows = () => fake.tables.sf_sessions.filter((s: any) => s.machine_id === 'm-large');
  const bigRow = () => rows().find((s: any) => s.native_id === big);
  const reader = async () => (await remoteSessions(sb.api, 'reader')).find((e) => e.nativeId === big)!;

  let r = await send(fake, opts());
  assert.equal(r.sessions, 2, 'both are added');
  assert.deepEqual(r.held, [bigPath], 'and the large one is reported');
  assert.ok(!bigRow().chunks, 'without its transcript');
  assert.equal(fake.files.size, 1);
  assert.equal((await remoteMessages(sb.api, await reader())).events.length, 1, 'its messages are there');
  assert.ok((await found(sb, 'large')).has(bigRow().id), 'and searchable');
  await assert.rejects(pull(sb.api, await reader()), /whole transcript is not in the cloud.*sf sync allow/);
  // Growth only adds the new lines' messages; still no files.
  appendFileSync(bigPath, JSON.stringify({ type: 'user', uuid: 'more', parentUuid: big, sessionId: big, timestamp: '2026-12-01T09:01:00.000Z', message: { role: 'user', content: 'more' } }) + '\n');
  r = await send(fake, opts());
  assert.equal(r.lines, 1);
  assert.equal(fake.files.size, 1);

  // Allowed: the transcript uploads, and keeps syncing after that without a choice.
  r = await send(fake, opts([bigPath]));
  assert.equal(r.sessions, 1);
  assert.ok(bigRow().chunks);
  assert.match(readFileSync(await pull(sb.api, await reader()), 'utf8'), /"content":"more"/);
  r = await send(fake, opts());
  assert.deepEqual([r.sessions, r.held], [0, []]);
});

test('a Codex rename alone updates the title in the cloud, without uploading the transcript again', async () => {
  const codexHome = path.join(process.env.SF_HOME_OVERRIDE!, '.codex');
  const dir = path.join(codexHome, 'sessions', '2026', '12', '02');
  mkdirSync(dir, { recursive: true });
  const name = 'rollout-2026-12-02T10-00-00-019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f.jsonl';
  cpSync(path.join(FIX, name), path.join(dir, name));
  setSecret('refresh-token', 'rt');
  const fake = fakeSupabase();
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  const nativeId = '019ad0a1-2b3c-7d4e-8f50-6a7b8c9d0e1f';
  const entries = () => listSessions().filter((e) => e.agent === 'codex' && e.nativeId === nativeId);
  const title = async () => (await remoteSessions(sb.api, 'm-2')).find((e) => e.nativeId === nativeId)?.title;
  assert.equal((await send(fake, { entries: entries(), machineId: 'm-1' })).sessions, 1);
  const before = await title();
  const files = fake.files.size;
  assert.equal((await send(fake, { entries: entries(), machineId: 'm-1' })).sessions, 0, 'up to date');

  // What the Codex app and /rename do: append to session_index.jsonl, leave the rollout alone.
  appendFileSync(path.join(codexHome, 'session_index.jsonl'), JSON.stringify({ id: nativeId, thread_name: 'Renamed in Codex', updated_at: '2026-12-16T10:00:00Z' }) + '\n');
  const r = await send(fake, { entries: entries(), machineId: 'm-1' });
  assert.deepEqual([r.sessions, r.lines], [1, 0]);
  assert.notEqual(before, 'Renamed in Codex');
  assert.equal(await title(), 'Renamed in Codex');
  assert.equal(fake.files.size, files, 'no transcript files uploaded for a rename');
  assert.equal((await send(fake, { entries: entries(), machineId: 'm-1' })).sessions, 0, 'up to date again');
});

test('by default the console view goes up and no transcript; an old copy of one is not read, and prune removes it', async () => {
  const { prune, savedConversation, transcriptParts } = await import('../src/sync/engine.js');
  const home = process.env.SF_HOME_OVERRIDE!;
  const proj = path.join(home, '.claude', 'projects', '-tmp-console');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, 'cccccccc-1b2c-4d3e-8f40-a1b2c3d4e5f6.jsonl');
  const at = (n: number) => `2026-12-01T09:00:${String(n).padStart(2, '0')}.000Z`;
  let n = 0;
  let last: string | null = null;
  const add = (type: 'user' | 'assistant', content: unknown) => {
    const uuid = `u${++n}`;
    appendFileSync(file, JSON.stringify({ parentUuid: last, type, uuid, cwd: '/tmp/console', sessionId: 'cccccccc-1b2c-4d3e-8f40-a1b2c3d4e5f6', timestamp: at(n), message: { role: type, content } }) + '\n');
    last = uuid;
  };
  const text = (t: string) => [{ type: 'text', text: t }];
  const output = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
  setSecret('refresh-token', 'rt');
  const fake = fakeSupabase();
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  const entries = () => listSessions().filter((e) => e.cwd === '/tmp/console');
  const push = (transcripts: 'all' | 'off') => send(fake, { machineId: 'm-c', maxMB: 100, transcripts, entries: entries() });
  const reader = async () => (await remoteSessions(sb.api, 'reader')).find((e) => e.cwd === '/tmp/console')!;
  const saved = async () => (await savedConversation(sb.api, await reader())).events.map((e: any) => `${e.role ?? e.kind}: ${e.text ?? e.output ?? e.input.command}`);

  add('user', 'run the tests');
  add('assistant', [{ type: 'thinking', thinking: 'secret thoughts' }, ...text('Running them.')]);
  add('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }]);
  await push('off');
  // Uploaded in the middle of the turn: what there is so far, and the rest joins it.
  assert.deepEqual(await saved(), ['user: run the tests', 'assistant: Running them.', 'tool_call: npm test']);
  add('user', [{ type: 'tool_result', tool_use_id: 't1', content: output }]);
  add('assistant', text('All pass.'));
  add('user', 'thanks');
  assert.equal((await push('off')).lines, 3);
  const all = ['user: run the tests', 'assistant: Running them.', 'tool_call: npm test', 'tool_result: line 1\nline 2\nline 3\n… +40 lines\nline 44\nline 45\nline 46\nline 47\nline 48\nline 49\nline 50', 'assistant: All pass.', 'user: thanks'];
  assert.deepEqual(await saved(), all);
  assert.equal(fake.files.size, 0);
  assert.equal(await transcriptParts(sb.api, await reader()), undefined);
  await assert.rejects(pull(sb.api, await reader()), /whole transcript is not in the cloud/);
  // Search and sf status read the messages, which hold no steps.
  assert.deepEqual((await remoteMessages(sb.api, await reader())).events.map((e: any) => e.text), ['run the tests', 'All pass.', 'thanks']);

  // Everything, once turned on; and uploading it all again leaves no step twice.
  await push('all');
  assert.ok(await transcriptParts(sb.api, await reader()));
  assert.ok(readFileSync(await pull(sb.api, await reader()), 'utf8').includes('line 20'));
  assert.deepEqual(await saved(), all);

  // Off again: that copy falls behind, so it is not what a fork reads.
  add('user', 'and the docs');
  await push('off');
  assert.equal(fake.files.size, 1);
  assert.equal(await transcriptParts(sb.api, await reader()), undefined);
  await assert.rejects(pull(sb.api, await reader()), /whole transcript is not in the cloud/);
  assert.equal((await saved()).at(-1), 'user: and the docs');
  assert.deepEqual(await prune(sb.api, true), { sessions: 1, files: 1 });
  assert.deepEqual(await prune(sb.api), { sessions: 1, files: 1 });
  assert.equal(fake.files.size, 0);
  assert.deepEqual(await saved(), [...all, 'user: and the docs']);
});

test('a session row that is not readable is listed by its id, and its messages are refused', async () => {
  const p = project('unreadable');
  const keys = deriveKeys(newContentKey());
  p.fake.tables.sf_machines.push({ id: 'm-3', name: 'old-mac' });
  p.fake.tables.sf_sessions.push({ id: 'sealed', machine_id: 'm-3', agent: 'claude', account: 'default', native_id: 'n-sealed', updated_at: '2026-12-01T00:00:00Z', meta: encryptText(keys, JSON.stringify({ title: 'Sealed' }), 'sealed:meta') });
  p.fake.tables.sf_messages.push({ session_id: 'sealed', seq: 0, body: encryptText(keys, JSON.stringify({ role: 'user', text: 'hi' }), 'sealed:message:0') });
  const before = p.fake.requests.length;
  const e = (await remoteSessions(p.sb.api, 'm-9')).find((x) => x.remoteId === 'sealed')!;
  assert.equal(e.title, undefined);
  await assert.rejects(remoteMessages(p.sb.api, e), /Unknown record format/);
  // Its machine is this person's, so nobody is asked who else there is.
  assert.deepEqual(asked(p.fake.requests.slice(before)), ['ls', 'store_read']);
});
