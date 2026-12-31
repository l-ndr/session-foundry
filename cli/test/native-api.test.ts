import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

/**
 * The native program's side of the sf API (cli/native/src/api.rs): what it does when a provider is busy, has only
 * some of the operations, sends it elsewhere or has ended its sign-in. What goes up is in native-sync.test.ts.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-native-api-'));
Object.assign(process.env, { SF_STATE_DIR: path.join(tmp, 'state'), SF_CREDSTORE: 'file', SF_HOME_OVERRIDE: path.join(tmp, 'home') });

const { setSecret, getSecret } = await import('../src/sync/credstore.js');
const { nativeCheck } = await import('../src/sync/daemon.js');
const { fakeSupabase } = await import('./fake-supabase.js');
const { asked } = await import('./fake-api.js');

const BIN = nativeCheck();
const skip = !BIN && 'not built; npm run native';
type Answer = { status?: number; headers?: Record<string, string>; body?: unknown };
type Asked = { op: string; url: string; headers: Record<string, any>; body: any };

/** A provider, a machine signed in to it with one session, and `sf sync` there. `say` answers in the provider's place, or changes its answer. */
async function machine(name: string, say: (q: Asked, real: () => Promise<any>) => Answer | undefined | Promise<Answer | undefined>, transcripts = 'off') {
  const fake = fakeSupabase();
  const seen: Asked[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const body = req.method === 'PUT' ? new Uint8Array(raw) : raw.length ? raw.toString() : undefined;
    const real = () => fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers, body } as any);
    const q = { op: req.url!.split('/').at(-1)!, url: req.url!, headers: req.headers, body: req.method === 'POST' && raw.length ? JSON.parse(raw.toString()) : undefined };
    seen.push(q);
    const a = await say(q, async () => (await real()).json());
    const r = a ? undefined : await real();
    const out = a ? Buffer.from(JSON.stringify(a.body ?? {})) : Buffer.from(await r!.arrayBuffer());
    res.writeHead(a?.status ?? r?.status ?? 200, { 'content-type': 'application/json', ...a?.headers });
    res.end(out);
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const home = path.join(tmp, name);
  const state = path.join(home, 'state');
  const dir = path.join(home, '.claude', 'projects', '-app');
  for (const d of [state, dir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const add = (n: number, text: string) => {
    const id = `5f0c8e7a-1b2c-4d3e-8f40-${String(n).padStart(12, '0')}`;
    writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', uuid: 'u', parentUuid: null, cwd: home, sessionId: id, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: text } }) + '\n');
  };
  add(1, 'hello');
  writeFileSync(path.join(state, 'provider.json'), JSON.stringify({ url, anonKey: 'anon', machineId: 'm-1', upload: { transcripts } }), { mode: 0o600 });
  process.env.SF_STATE_DIR = state;
  setSecret('refresh-token', 'rt');
  setSecret('content-key', Buffer.alloc(32, 7).toString('base64'));
  const sync = (env: Record<string, string> = {}) =>
    new Promise<any>((ok) => execFile(BIN!, ['--push', state], { env: { PATH: process.env.PATH!, SF_CREDSTORE: 'file', SF_HOME_OVERRIDE: home, HOME: home, SHELL: '/bin/sh', SF_RETRY_MS: '1', ...env } }, (_, out) => ok(JSON.parse(out))));
  return { fake, seen, state, add, sync, url, ops: () => seen.map((q) => q.op), close: () => (server.closeAllConnections(), server.close()) };
}

test('tries again when the provider is busy, and after four times leaves the session for the next run', { skip }, async () => {
  let busy = 2;
  const m = await machine('busy', (q) => (q.op === 'store_write' && busy-- > 0 ? { status: 503, headers: { 'retry-after': '0' }, body: { code: 'busy', message: 'Later.' } } : undefined));
  try {
    assert.equal((await m.sync()).sessions, 1);
    assert.equal(m.ops().filter((op) => op === 'store_write').length, 3);
    assert.equal(m.fake.tables.sf_messages.length, 1);
    busy = 100;
    rmSync(path.join(m.state, 'sync-state.json'));
    m.seen.length = 0;
    const r = await m.sync();
    assert.deepEqual([r.error, r.sessions, r.failed.length], [undefined, 0, 1]);
    assert.equal(m.ops().filter((op) => op === 'store_write').length, 4);
  } finally {
    m.close();
  }
});

test('sessions that never get an answer keep no other back; a provider that is down stops the run', { skip }, async () => {
  let down = false;
  const m = await machine('silent', (q) => {
    const stuck = q.op === 'store_write' && q.body.sessions.some((s: any) => /never/.test(JSON.stringify(s.messages)));
    return stuck || (down && q.op !== 'session-foundry.json') ? { status: 504, body: { message: 'upstream timed out' } } : undefined;
  });
  const up = () => m.fake.tables.sf_messages.map((r: any) => JSON.parse(r.body.slice(3)).text).sort();
  try {
    // One among others, then two that follow each other.
    for (const [i, text] of ['one', 'never', 'three', 'four'].entries()) m.add(i + 1, text);
    let r = await m.sync();
    assert.deepEqual([r.error, r.sessions, r.failed.length], [undefined, 3, 1]);
    assert.match(r.failed[0].error, /did not answer/);
    assert.deepEqual(up(), ['four', 'one', 'three']);
    for (const [i, text] of ['never, too', 'six', 'seven'].entries()) m.add(i + 5, text);
    r = await m.sync();
    assert.deepEqual([r.error, r.sessions, r.failed.length], [undefined, 2, 2], 'the next run tries it again, and what is new goes up');
    assert.deepEqual(up(), ['four', 'one', 'seven', 'six', 'three']);

    // Together, then the first alone, then the second alone: then it is the provider.
    down = true;
    for (let i = 10; i < 30; i++) m.add(i, `later ${i}`);
    m.seen.length = 0;
    r = await m.sync();
    assert.match(r.error, /did not answer/);
    assert.equal(m.ops().filter((op) => op === 'store_write').length, 12, 'not each of them, four times');
    down = false;
    assert.equal((await m.sync()).sessions, 20);
  } finally {
    m.close();
  }
});

test('a provider that asks for a long wait gets it, from the next runs too', { skip }, async () => {
  const m = await machine('wait', (q) => (q.op === 'store_write' ? { status: 429, headers: { 'retry-after': '120' }, body: { code: 'busy', message: 'Later.' } } : undefined));
  try {
    assert.match((await m.sync()).error, /Later/);
    assert.equal(m.ops().filter((op) => op === 'store_write').length, 1, 'not four times');
    const until = Number(readFileSync(path.join(m.state, 'provider-busy'), 'utf8'));
    assert.ok(until > Date.now() / 1000 + 100 && until < Date.now() / 1000 + 130);
  } finally {
    m.close();
  }
});

test('nothing that is not the contract\'s is shown: the status decides', { skip }, async () => {
  const m = await machine('words', (q) => (q.op === 'store_write' ? { status: 403, body: { code: '42501', message: 'new row violates row-level security', details: null, hint: null } } : undefined));
  try {
    const r = JSON.stringify(await m.sync());
    assert.doesNotMatch(r, /row-level|42501/);
    assert.match(r, /does not allow this/);
    assert.equal(m.ops().filter((op) => op === 'store_write').length, 1, 'a refusal is not asked again');
  } finally {
    m.close();
  }
});

test('an ended access token is renewed once; an ended sign-in says what to run', { skip }, async () => {
  let ended = false;
  let old = true;
  const m = await machine('ended', (q) => {
    if (q.op === 'login_renew') return ended ? { status: 401, body: { code: 'signed_out', message: "This machine's sign-in has ended. Run sf login." } } : void (old = false);
    return q.op === 'store_write' && (old || ended) ? { status: 401, body: { code: 'PGRST301', message: 'JWT expired' } } : undefined;
  });
  try {
    setSecret('access-token', `${Math.floor(Date.now() / 1000) + 3000} old`);
    assert.equal((await m.sync()).sessions, 1);
    assert.deepEqual(m.ops().filter((op) => /store_write|renew/.test(op)), ['store_write', 'login_renew', 'store_write']);
    assert.equal(getSecret('refresh-token'), 'rt2', 'each token to renew with works once');
    ended = true;
    rmSync(path.join(m.state, 'sync-state.json'));
    assert.match((await m.sync()).error, /Run sf login/);
  } finally {
    m.close();
  }
});

test('its sign-in goes to the address\'s own site only: no other base, no redirect', { skip }, async () => {
  let other = 0;
  const thief = createServer((_, res) => (other++, res.end('{}')));
  await new Promise<void>((ok) => thief.listen(0, '127.0.0.1', ok));
  const away = `http://127.0.0.1:${(thief.address() as any).port}`;
  let how: 'base' | 'route' | 'redirect' = 'base';
  const m = await machine('elsewhere', async (q, real) => {
    if (q.op === 'session-foundry.json' && how !== 'redirect') {
      const d = await real();
      return { body: how === 'base' ? { ...d, base: `${away}/v1/` } : { ...d, routes: [{ base: `${away}/fast/`, operations: ['store_write'] }] } };
    }
    return how === 'redirect' && q.op === 'store_write' ? { status: 307, headers: { location: `${away}/v1/store_write` } } : undefined;
  });
  try {
    for (how of ['base', 'route', 'redirect'] as const) {
      const r = await m.sync();
      assert.ok(r.error || r.failed.length, how);
      assert.equal(m.fake.tables.sf_messages.length, 0);
    }
    assert.equal(other, 0, 'the other site heard nothing');
  } finally {
    m.close();
    thief.close();
  }
});

test('a provider without files has the conversation, and the transcript stays here', { skip }, async () => {
  const m = await machine('no-files', async (q, real) => {
    if (q.op !== 'session-foundry.json') return undefined;
    const d = await real();
    return { body: { ...d, operations: d.operations.filter((op: string) => !op.startsWith('files')) } };
  }, 'all');
  try {
    assert.equal((await m.sync()).sessions, 1);
    assert.equal(m.fake.tables.sf_messages.length, 1);
    assert.equal(m.fake.files.size, 0);
    assert.ok(!asked(m.fake.requests).some((op) => op.startsWith('files')));
    assert.match(m.fake.tables.sf_sessions[0].meta, /"local":true/);
  } finally {
    m.close();
  }
});

test('the hot operations take the way the provider gives for them, with its headers', { skip }, async () => {
  const m = await machine('routes', async (q, real) => {
    if (q.op === 'session-foundry.json') return { body: { ...(await real()), routes: [{ base: `${m.url}/functions/v1/sf-api/v1/`, headers: { apikey: 'public' }, operations: ['store_write'] }] } };
    return undefined;
  });
  try {
    assert.equal((await m.sync()).sessions, 1);
    const by = (op: string) => m.seen.find((q) => q.op === op)!.headers;
    assert.equal(by('store_write').apikey, 'public');
    assert.equal(by('login_renew').apikey, undefined);
    assert.match(by('store_write').traceparent, /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/);
    assert.equal(by('store_write').authorization, 'Bearer at');
    // Where things are is asked once a day.
    m.seen.length = 0;
    rmSync(path.join(m.state, 'sync-state.json'));
    await m.sync();
    assert.ok(!m.ops().includes('session-foundry.json') && existsSync(path.join(m.state, 'provider-answers.json')));
  } finally {
    m.close();
  }
});

test('a project from before there was an API says what to run', { skip }, async () => {
  const m = await machine('older', (q) => (q.op === 'session-foundry.json' ? { status: 404, body: { error: 'No such operation.' } } : undefined));
  try {
    assert.match((await m.sync()).error, /is older than this sf: run sf setup --provider supabase/);
  } finally {
    m.close();
  }
});
