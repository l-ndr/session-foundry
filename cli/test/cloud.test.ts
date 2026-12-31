import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

// What the commands do when the cloud is not as it should be: a sign-in that
// has ended, rows that are not what sf writes, a machine that is not there.
// Run as a person runs them, against a fake Supabase on loopback.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-cloud-'));
const home = path.join(tmp, 'home');
const state = path.join(tmp, 'state');
Object.assign(process.env, { SF_STATE_DIR: state, SF_HOME_OVERRIDE: home, SF_CREDSTORE: 'file' });

const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
const { deleteSecret, setSecret } = await import('../src/sync/credstore.js');
const { Api, refused, signInEnded } = await import('../src/sync/api.js');
const { Supabase } = await import('../src/sync/supabase.js');
const { fetchWithin } = await import('../src/sync/http.js');
const { remoteLatest, remoteSessions, savedConversation } = await import('../src/sync/engine.js');
const { cloudId } = await import('../src/util.js');
const { parseProgress, planCount, progressLine } = await import('../src/sync/progress.js');
const { assignShortIds, resolveSession } = await import('../src/catalog.js');
const { planText } = await import('../src/overview.js');
const { renderTranscript, sessionRows } = await import('../src/render.js');
const { keyTag, nameTag } = await import('../src/remote/device.js');
const { sealEvent } = await import('../src/remote/protocol.js');
const { asked } = await import('./fake-api.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.resolve(here, '../../../cli/test/fixtures');
const CLAUDE_ID = '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6';
const HERE = 'aaaaaaaa-0000-4000-8000-000000000001';
const MINI = 'bbbbbbbb-0000-4000-8000-000000000002';
const ENDED = "This machine's sign-in has ended. Run sf login.";
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const p1 = (o: unknown) => 'p1.' + JSON.stringify(o);

const fake = fakeSupabase();
/** What the provider answers a renewal with: a refusal, a failure of its own, or a new token. */
const auth: { refresh: 'ok' | 'refused' | 'down' } = { refresh: 'ok' };
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (req.url!.endsWith('/login_renew') && auth.refresh !== 'ok') {
    res.writeHead(auth.refresh === 'refused' ? 401 : 500, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(auth.refresh === 'refused' ? { code: 'signed_out', message: 'This sign-in has ended.' } : { message: 'upstream connect error' }));
  }
  const r = await fake.impl(`http://${req.headers.host}${req.url}`, { method: req.method, headers: req.headers as any, body: chunks.length ? Buffer.concat(chunks).toString() : undefined } as any);
  res.writeHead(r.status, { 'content-type': 'application/json' });
  res.end(Buffer.from(await r.arrayBuffer()));
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
after(() => (server.closeAllConnections(), server.close()));
const url = `http://127.0.0.1:${(server.address() as any).port}`;

// This machine, signed in, with one session of its own; another machine with one more.
mkdirSync(state, { recursive: true, mode: 0o700 });
writeFileSync(path.join(state, 'supabase.json'), JSON.stringify({ url, anonKey: 'anon', email: 'dev@example.test', machineId: HERE, machineName: 'laptop' }), { mode: 0o600 });
setSecret('refresh-token', 'rt');
const contentKey = newContentKey();
setSecret('content-key', contentKey.toString('base64'));
const project = path.join(home, '.claude', 'projects', '-home-dev-acme-app');
mkdirSync(project, { recursive: true });
cpSync(path.join(FIX, `${CLAUDE_ID}.jsonl`), path.join(project, `${CLAUDE_ID}.jsonl`));
// The other machine takes commands: its key carries this person's content key's tag, as sf remote on leaves it.
const keys = deriveKeys(contentKey);
const miniKey = generateKeyPairSync('ed25519');
const miniPublic = Buffer.from((miniKey.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64');
fake.tables.sf_machines.push(
  { id: HERE, name: 'laptop', name_tag: nameTag(keys, HERE, 'laptop'), platform: 'test', last_seen: ago(0), revoked_at: null },
  { id: MINI, name: 'mini', name_tag: nameTag(keys, MINI, 'mini'), platform: 'test', last_seen: ago(1), revoked_at: null, device_key: miniPublic, device_key_tag: keyTag(keys, MINI, miniPublic) },
);
const THERE = 'c'.repeat(32);
fake.tables.sf_sessions.push({ id: THERE, machine_id: MINI, agent: 'claude', account: 'default', native_id: '11111111-2222-4333-8444-555555555555', meta: p1({ title: 'Remote thing', cwd: '/home/dev/acme-app' }), updated_at: ago(5), size_bytes: 10, imported: false });

/** sf as a person at a terminal runs it, with no agent's program to find and none of this chat's own variables. */
function sf(...args: string[]): Promise<{ out: string; err: string; code: number }> {
  const cli = path.join(here, '..', 'src', 'cli.js');
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
  for (const k of Object.keys(env)) if (/^(path|claude_config_dir|codex_home|claude_code_session_id|codex_thread_id|sf_chat)$/i.test(k)) delete env[k];
  env.PATH = path.join(tmp, 'no-programs');
  return new Promise((ok) => execFile(process.execPath, [cli, ...args], { env, encoding: 'utf8', cwd: tmp }, (e, out, err) => ok({ out, err, code: e ? Number((e as any).code) : 0 })));
}

test('a renewal the provider refuses is a sign-in that has ended; a failure of its own is not, and a gateway\'s words are not shown', async () => {
  const api = (status: number, body: object) => new Api({ url: 'https://abc.supabase.co' }, (async (u: any, init: any) => (String(u).endsWith('/login_renew') ? new Response(JSON.stringify(body), { status }) : fake.impl(u, init))) as typeof fetch);
  deleteSecret('access-token');
  const ended = await api(401, { code: 'signed_out', message: 'Already used.' }).once('machines', {}).catch((e) => e);
  assert.equal(ended.message, ENDED);
  assert.ok(signInEnded(ended) && refused(ended), 'asking again will not help');
  // Too many at once, or it fails: not this machine's sign-in.
  for (const [status, body, says] of [
    [429, { code: 'busy', message: 'Too many at once.' }, 'Too many at once.'],
    [503, { message: 'upstream connect error' }, 'abc.supabase.co is busy. Try again in a while.'],
    [500, { message: 'Database error' }, 'abc.supabase.co did not answer (login_renew: HTTP 500).'],
  ] as const) {
    const err = await api(status, body).once('machines', {}).catch((e) => e);
    assert.equal(err.message, says);
    assert.ok(!signInEnded(err) && !refused(err));
  }
});

test('a sign-in that has ended: every command says so, once, and none says there is no such session', async () => {
  assert.match((await sf('ls', '--all')).out, /Remote thing/, 'signed in, the other machine is there');
  auth.refresh = 'refused';
  deleteSecret('access-token');
  try {
    for (const args of [['ls', '--all'], ['ls', '--all', '--json'], [], ['status', THERE, '--json'], ['show', CLAUDE_ID], ['send', THERE, 'hi', '--json'], ['machines'], ['inbox', '--json'], ['search', 'login'], ['sync']]) {
      assert.deepEqual(await sf(...args), { out: '', err: `sf: ${ENDED}\n`, code: 1 }, `sf ${args.join(' ')}`);
    }
    const doctor = JSON.parse((await sf('doctor', '--json')).out);
    const labels: string[] = doctor.checks.map((c: any) => c.label);
    assert.deepEqual(doctor.checks.find((c: any) => /sign-in/.test(c.label)), { ok: false, label: "This machine's sign-in has ended", fix: 'Run: sf login', who: 'user' });
    assert.ok(!labels.some((l) => /^Signed in as|did not answer/.test(l)), labels.join('\n'));
    assert.equal(doctor.ok, false);

    // The provider failing is something else: this machine's sessions are still listed, with the reason.
    auth.refresh = 'down';
    const down = await sf('ls', '--all');
    assert.match(down.err, /^\(other machines unavailable: 127\.0\.0\.1:\d+ did not answer \(login_renew: HTTP 500\)\.\)\n$/);
    assert.match(down.out, /Fix the login bug/);
    assert.equal(down.code, 0);
  } finally {
    auth.refresh = 'ok';
  }
});

test('sf doctor says who the provider is, and what it says is wrong with how it is set up', async () => {
  const checks = async () => JSON.parse((await sf('doctor', '--json')).out).checks as { ok: boolean; label: string; fix?: string }[];
  const well = await checks();
  assert.ok(well.some((c) => c.ok && /^127\.0\.0\.1:\d+ answers in \d+ ms \(.+\)$/.test(c.label)), JSON.stringify(well));
  assert.ok(!well.some((c) => /by anyone|did not answer|older than/.test(c.label)), JSON.stringify(well));
  fake.storage.public = true;
  try {
    assert.deepEqual((await checks()).find((c) => /by anyone/.test(c.label)), { ok: false, label: 'Files in the cloud can be downloaded by anyone', fix: 'Close them.', who: 'user' });
  } finally {
    fake.storage.public = false;
  }
});

test('sf ls shows a session that ended its turn in a question as waiting, here and elsewhere, for a week', async () => {
  const row = fake.tables.sf_sessions[0];
  const file = path.join(project, `${CLAUDE_ID}.jsonl`);
  const seen = path.join(state, 'progress-state.json');
  const states = async (...args: string[]) => Object.fromEntries(JSON.parse((await sf('ls', '--json', ...args)).out).map((e: any) => [e.remoteId ?? e.nativeId, e.state]));
  const asked = (days: number) => {
    row.progress = p1({ needs: 'Shall I push?', moved: ago(days * 1440) });
    writeFileSync(seen, JSON.stringify({ sessions: { [file]: { waits: true, moved: ago(days * 1440) } } }));
  };
  try {
    utimesSync(file, new Date(ago(60)), new Date(ago(60))); // not written to just now, which would say it is at work
    asked(6);
    const both = await states('--all');
    assert.deepEqual([both[CLAUDE_ID], both[THERE]], ['waiting', 'waiting']);
    // One that only asked something is not at work: it can still go to the trash (sf rm refuses one that is).
    const { id } = JSON.parse((await sf('ls', '--all', '--json')).out).find((e: any) => e.nativeId === CLAUDE_ID);
    for (const args of [['rm', id, '-y'], ['restore', id]]) assert.deepEqual([(await sf(...args)).err], ['']);
    asked(8);
    const old = await states('--all');
    assert.deepEqual([old[CLAUDE_ID], old[THERE]], [undefined, undefined]);
  } finally {
    delete row.progress;
    rmSync(seen, { force: true });
  }
});

test('a session that is named, found or waiting costs its own row, not the list of all of them', async () => {
  const [d, e] = ['d', 'e'].map((x) => x.repeat(32));
  for (const id of [d, e]) fake.tables.sf_sessions.push({ ...fake.tables.sf_sessions[0], id, native_id: `${id.slice(0, 8)}-2222-4333-8444-555555555555`, updated_at: ago(9) });
  Object.assign(fake.tables.sf_sessions[1], { state: 'waiting', state_at: ago(1), host_machine: MINI });
  /** What of the list each request took: a filter, or all of it. */
  const reads = async (...args: string[]) => {
    fake.requests.length = 0;
    const r = await sf(...args, '--json');
    const lists = fake.requests.filter((q) => q.url.endsWith('/ls') && q.body.fields?.includes('meta')).map((q) => q.body.ids?.join() ?? q.body.native_id ?? 'all');
    return { json: r.code ? undefined : JSON.parse(r.out), err: r.err, lists };
  };
  try {
    rmSync(path.join(state, 'shown-ids.json'), { force: true });
    let r = await reads('status', THERE);
    assert.deepEqual([r.json.id, r.json.machine, r.json.title, r.lists], [THERE, 'mini', 'Remote thing', [THERE]]);
    r = await reads('status', fake.tables.sf_sessions[0].native_id);
    assert.deepEqual([r.json.title, r.lists], ['Remote thing', ['11111111-2222-4333-8444-555555555555']]);

    // The list gives each a short id, and from then on that costs one row too, and every command shows it.
    const all = await reads('ls', '--all');
    assert.deepEqual(all.lists, ['all']);
    const short = all.json.find((x: any) => x.remoteId === THERE).id;
    r = await reads('status', short);
    assert.deepEqual([r.json.id, r.json.title, r.lists], [short, 'Remote thing', [THERE]]);
    assert.equal((await reads('status', THERE)).json.id, short);
    r = await reads('inbox');
    assert.deepEqual([r.json.needs.map((n: any) => [n.id, n.title]), r.lists], [[[all.json.find((x: any) => x.remoteId === d).id, 'Remote thing']], [d]]);

    // This machine's own, by its id in Supabase or the agent's.
    for (const id of [cloudId(HERE, 'claude', 'default', CLAUDE_ID), CLAUDE_ID]) assert.equal((await reads('status', id)).json.source, 'local');
    // One no list has, one that is gone since, and the start of one: the whole list decides.
    r = await reads('status', 'f'.repeat(32));
    assert.match(r.err, /No session/);
    assert.deepEqual(r.lists, ['f'.repeat(32)]);
    assert.deepEqual((await reads('status', d.slice(0, 8))).json.title, 'Remote thing');
    fake.tables.sf_sessions.splice(0, 1, { ...fake.tables.sf_sessions[0], deleted_at: ago(0) });
    r = await reads('status', short);
    assert.match(r.err, /No session/);
    assert.deepEqual(r.lists, [THERE, 'all']);
  } finally {
    fake.tables.sf_sessions.splice(1);
    fake.tables.sf_sessions[0].deleted_at = null;
  }
});

test('what each reading command asks the provider: no call that another has answered already', async () => {
  const counted = async (...args: string[]) => {
    fake.requests.length = 0;
    assert.equal((await sf(...args)).code, 0, args.join(' '));
    assert.ok(fake.requests.every((r) => /\/sf-api\//.test(r.url)), `sf ${args.join(' ')} asks nothing but the API`);
    return asked(fake.requests).sort();
  };
  fake.tables.sf_messages.push({ session_id: THERE, seq: 0, body: p1({ role: 'user', text: 'Hello there' }) });
  await sf('ls', '--all');
  assert.deepEqual(await counted('ls', '--all'), ['ls', 'ls', 'machines', 'machines']);
  assert.deepEqual(await counted('status', THERE), ['ls', 'ls', 'machines', 'machines', 'machines', 'store_read']);
  assert.deepEqual(await counted('show', THERE), ['ls', 'machines', 'machines', 'store_read']);
  assert.deepEqual(await counted('files', THERE), ['files', 'ls', 'machines', 'machines']);
  assert.deepEqual(await counted('machines'), ['ls', 'machines']);
  fake.tables.sf_messages.length = 0;
});

const port = (s: net.Server) => new Promise<number>((ok) => s.listen(0, '127.0.0.1', () => ok((s.address() as net.AddressInfo).port)));
/** How a request ended, and after how long. */
const ended = async (p: Promise<Response>) => {
  const from = Date.now();
  const how = await p.then((r) => r.status, (e: Error) => e.message);
  return { how, ms: Date.now() - from };
};

test('a provider that takes the connection and never answers is given up on once, not once for each request', async () => {
  // What a firewall or a VPN that drops packets looks like.
  // Requests, not connections: whether Node keeps a spare one or opens another differs by version.
  let asked = 0;
  const hole = net.createServer((s) => s.on('data', () => asked++).on('error', () => undefined));
  const at = `http://127.0.0.1:${await port(hole)}`;
  const none = (s: number) => `${new URL(at).host} did not answer in ${s} seconds`;
  try {
    const quick = 600;
    const ask = fetchWithin(quick, 20_000, 700);
    // Five at once, on the two connections there are: the three that wait their turn end with the first two.
    const five = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((x) => ended(ask(`${at}/rest/v1/${x}`))));
    assert.deepEqual(five.map((r) => r.how), Array(5).fill(none(1)));
    for (const r of five) assert.ok(r.ms >= quick - 50 && r.ms < 2 * quick, `${r.ms} ms`);
    // What is asked next is not asked at all, whatever it is.
    const settled = () => new Promise<number>((ok) => setTimeout(() => ok(asked), 50));
    const before = await settled();
    assert.equal(before, 2);
    for (const [path, method] of [['/rest/v1/f', 'GET'], ['/auth/v1/token', 'POST'], ['/functions/v1/sf-api/ls', 'POST']]) {
      const next = await ended(ask(at + path, { method }));
      assert.deepEqual([next.how, next.ms < 200], [none(1), true], `${method} ${path} after ${next.ms} ms`);
    }
    assert.equal(await settled(), before);
    // A process that stays asks again later, and waits once more.
    await new Promise((r) => setTimeout(r, 700));
    const later = await ended(ask(`${at}/rest/v1/g`));
    assert.ok(later.how === none(1) && later.ms >= quick - 50, JSON.stringify(later));
    assert.equal(await settled(), before + 1);
    // No connection in time is no answer either, for what may take long too: here one that never becomes https.
    const patient = fetchWithin(300, 20_000, 700);
    const never = await ended(patient(`${at.replace('http:', 'https:')}/functions/v1/sf-api/ls`, { method: 'POST', body: '{}' }));
    assert.ok(never.how === none(0) && never.ms < 5000, JSON.stringify(never));
  } finally {
    hole.close();
  }
});

test('answers are asked for compressed, and read either way', async () => {
  const rows = JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, title: 'the same title' })));
  let sent = 0;
  const server = createServer((req, res) => {
    const zip = req.url === '/zip' && req.headers['accept-encoding'] === 'gzip';
    const body = zip ? gzipSync(rows) : Buffer.from(rows);
    sent = body.length;
    res.writeHead(200, zip ? { 'content-encoding': 'gzip' } : {}).end(req.url === '/bad' ? undefined : body);
  });
  const at = `http://127.0.0.1:${await port(server)}`;
  try {
    const ask = fetchWithin(5000, 5000, 100);
    assert.equal(await (await ask(`${at}/zip`)).text(), rows);
    assert.ok(sent < rows.length / 5, `${sent} of ${rows.length} bytes`);
    assert.equal(await (await ask(`${at}/plain`)).text(), rows);
    assert.equal(await (await ask(`${at}/bad`)).text(), '');
  } finally {
    server.close();
  }
});

test('what may take long is waited for, and a slow line is no failure; half an answer is', async () => {
  const takes = 900;
  const server = createServer((req, res) => {
    const what = req.url!.split('/').at(-1);
    if (what === 'slow') return void setTimeout(() => res.end('{}'), takes);
    if (what === 'never') return;
    res.writeHead(200);
    if (what === 'half') return void res.write('{"half":');
    // A byte now and then, for longer than the limit in all.
    if (what !== 'dripping') return void res.end('{}');
    let sent = 0;
    const drip = setInterval(() => (++sent < 8 ? res.write('x') : (clearInterval(drip), res.end())), takes / 8);
  });
  const at = `http://127.0.0.1:${await port(server)}`;
  const none = (s: number) => `${new URL(at).host} did not answer in ${s} seconds`;
  try {
    const ask = fetchWithin(600, 20_000, 700);
    // An Edge Function and a change to stored files answer when their work is done.
    const [fn, dripping] = await Promise.all([ended(ask(`${at}/functions/v1/slow`, { method: 'POST', body: '{}' })), ended(ask(`${at}/rest/v1/dripping`))]);
    assert.deepEqual([fn.how, dripping.how], [200, 200]);
    assert.ok(fn.ms >= takes - 50 && dripping.ms >= 600, JSON.stringify([fn, dripping]));
    // A read that stops halfway is given up on, and what waits on its own work beside it is left to finish.
    const [files, half] = await Promise.all([ended(ask(`${at}/storage/v1/object/slow`, { method: 'DELETE', body: '{}' })), ended(ask(`${at}/rest/v1/half`))]);
    assert.deepEqual([files.how, half.how], [200, none(1)]);
    // The same wait for a read is too long.
    const read = await ended(fetchWithin(300, 20_000, 700)(`${at}/rest/v1/slow`));
    assert.ok(read.how === none(0) && read.ms < takes, JSON.stringify(read));
    // An Edge Function that never answers ends too, later, and says nothing about the rest of Supabase.
    const long = fetchWithin(300, 700, 5000);
    const never = await ended(long(`${at}/functions/v1/never`, { method: 'POST', body: '{}' }));
    assert.ok(never.how === none(1) && never.ms >= 650, JSON.stringify(never));
    assert.equal((await ended(long(`${at}/rest/v1/now`))).how, 200);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// Everything a value should not be where text, a time, a number or a list is expected.
const WRONG = [5, true, null, ['x'], { a: 1 }, '', 'not a date'];
/** A row as sf's upload writes it, of a teammate's session on their machine. */
const row = (id: string, more: object = {}) => ({
  id: id.repeat(32), owner_id: 'user-2', team_id: 'team-1', machine_id: MINI, agent: 'claude', account: 'default', native_id: `n-${id}`,
  meta: p1({ title: `Title ${id}`, cwd: '/w', gitBranch: 'main', lastMessage: 'done', file: 'x.jsonl', local: true }),
  created_at: ago(90), updated_at: ago(30), synced_at: ago(29), size_bytes: 5, imported: false, state: 'idle', state_at: ago(30), progress_at: null, ...more,
});

test('a row that is not what sf writes takes no list down: every column and every field of its record, as everything it should not be', async () => {
  const lists = async (odd: object, what: string) => {
    const db = fakeSupabase();
    db.team.directory = { people: { 'user-2': 'mate@example.test' }, teams: { 'team-1': 'Team' } };
    db.tables.sf_machines.push({ id: HERE, name: 'laptop' }, { id: MINI, name: 'mini' });
    db.tables.sf_sessions.push(row('a'), odd, row('c'));
    const found = await remoteSessions(new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, db.impl).api, HERE);
    const list = assignShortIds(found.sort((x, y) => y.updatedAt.localeCompare(x.updatedAt)));
    assert.ok(list.length >= 2, `${what}: the rows beside it are listed`);
    sessionRows(list, { showRepo: true, width: 100 });
    assert.throws(() => resolveSession(list, 'zzzz'), /No session "zzzz"/, what);
    for (const e of list) {
      for (const k of ['agent', 'nativeId', 'account', 'path', 'updatedAt', 'machine', 'machineId', 'remoteId'] as const) assert.equal(typeof e[k], 'string', `${what}: ${k}`);
      for (const k of ['cwd', 'gitBranch', 'title', 'lastMessage', 'state', 'owner', 'team'] as const) assert.ok(e[k] === undefined || typeof e[k] === 'string', `${what}: ${k}`);
    }
    return list;
  };
  for (const to of WRONG) {
    for (const column of Object.keys(row('b'))) await lists(row('b', { [column]: to }), `${column} = ${JSON.stringify(to)}`);
    // Its record: the session is still listed, without the field.
    for (const field of ['title', 'cwd', 'gitBranch', 'lastMessage', 'file', 'local']) {
      const list = await lists(row('b', { meta: p1({ title: 'T', cwd: '/w', [field]: to }) }), `meta.${field} = ${JSON.stringify(to)}`);
      assert.equal(list.length, 3);
    }
  }
  for (const meta of ['p1.', 'p1.{', 'p1.5', 'p1.null', 'p1.[]', 'p1."x"', 'e2.xyz', 'x']) assert.equal((await lists(row('b', { meta }), `meta = ${meta}`)).length, 3);
  // An add-on's session is listed by the add-on's name; what can be no name is not.
  assert.deepEqual((await lists(row('b', { agent: 'notes' }), 'an add-on')).map((e) => e.nativeId).sort(), ['n-a', 'n-b', 'n-c']);
  assert.deepEqual((await lists(row('b', { agent: '\x1b[2Jnotes' }), 'no name')).map((e) => e.nativeId).sort(), ['n-a', 'n-c']);
});

test('a message, a step or a progress report that is not one is left out, and the rest is shown', async () => {
  const e = { ...row('a'), id: 'abcd', nativeId: 'n', path: 'remote:x', updatedAt: ago(1), sizeBytes: 1, remoteId: 'a'.repeat(32) } as any;
  const odd = [...WRONG.map((w) => p1(w)), 'p1.{', 'p1.', p1({ role: 'user', text: 5 }), p1({ role: 'system', text: 'x' }), p1({ kind: 'tool_call', role: 'user' }), 5, null, ['x']];
  for (const body of odd) {
    const db = fakeSupabase();
    const say = (seq: number, body: unknown) => db.tables.sf_messages.push({ session_id: e.remoteId, seq, body });
    say(0, p1({ role: 'user', text: 'hello' }));
    say(1, body);
    say(2, p1({ role: 'user', text: 'again', ts: 5 }));
    db.tables.sf_steps.push(
      { session_id: e.remoteId, seq: 0, turn: 0, body: p1([{ kind: 'tool_call', id: 'c', name: 'shell', input: { command: 'ls' } }]) },
      { session_id: e.remoteId, seq: 1, turn: 0, body },
      { session_id: e.remoteId, seq: 2, turn: 1, body: p1([5, null, 'x', { kind: 'tool_result', callId: 5, output: 'x' }, { kind: 'reasoning', text: ['x'] }, { kind: 'message', role: 'assistant', text: 'fine', ts: {} }]) },
    );
    const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, db.impl);
    assert.deepEqual(await remoteLatest(sb.api, e), [{ role: 'user', text: 'hello' }, { role: 'user', text: 'again' }], String(body));
    const whole = await savedConversation(sb.api, e);
    assert.deepEqual(whole.events.map((ev) => ev.kind), ['message', 'tool_call', 'message', 'message'], String(body));
    renderTranscript(e, whole, { full: true });
  }
  for (const report of [...WRONG, { plan: 5 }, { plan: 'abc' }, { plan: {} }, { last: 5, since: [], moved: {} }]) {
    const p = parseProgress(p1(report));
    assert.deepEqual(p, {}, JSON.stringify(report));
    assert.equal(progressLine(p), 'no plan');
  }
  const p = parseProgress(p1({ plan: [5, null, { text: 5, state: 'done' }, { text: 'x', state: 'odd' }, { text: 'ok', state: 'doing' }], last: 'npm test', since: 5 }));
  assert.deepEqual(p, { plan: [{ text: 'ok', state: 'doing' }], last: 'npm test' });
  assert.deepEqual(planCount(p), { done: 0, total: 1, now: 'ok' });
  assert.match(planText(p), /ok/);
});

test('sf, sf ls and sf status with a teammate\'s row that holds anything: the others are listed, and so is it', async () => {
  const before = fake.tables.sf_sessions.length;
  fake.team.directory = { people: { 'user-2': 'mate@example.test' }, teams: { 'team-1': 'Team' } };
  fake.tables.sf_sessions.push(
    row('d', { meta: p1({ title: ['x'], cwd: 5 }), progress: p1({ plan: 5, last: [] }), progress_at: ago(1) }),
    row('e', { meta: p1({ title: 'Theirs', cwd: '/w' }), agent: 'No name' }),
    row('f', { meta: 'p1.null', native_id: 'n-f', updated_at: ago(31) }),
  );
  fake.tables.sf_messages.push({ session_id: 'd'.repeat(32), seq: 0, body: p1({ role: 'user', text: ['x'] }) }, { session_id: 'd'.repeat(32), seq: 1, body: p1({ role: 'assistant', text: 'All done' }) });
  try {
    for (const args of [['ls', '--all'], []]) {
      const r = await sf(...args);
      assert.deepEqual([r.err, r.code], ['', 0], `sf ${args.join(' ')}`);
      assert.match(r.out, /Remote thing/);
      assert.match(r.out, /claude\/mate@example\.test/);
      assert.doesNotMatch(r.out, /No name|Theirs/);
    }
    const listed = JSON.parse((await sf('ls', '--all', '--json')).out);
    assert.deepEqual(listed.filter((e: any) => e.owner).map((e: any) => [e.nativeId, e.title, e.cwd]), [['n-d', undefined, undefined], ['n-f', undefined, undefined]]);
    const status = await sf('status', 'd'.repeat(32), '--json');
    assert.equal(status.code, 0, status.err);
    assert.deepEqual([JSON.parse(status.out).lastInput, JSON.parse(status.out).lastReply], [undefined, { text: 'All done' }]);
    const shown = await sf('show', 'd'.repeat(32));
    assert.deepEqual([shown.code, shown.err], [0, '']);
    assert.match(shown.out, /All done/);
  } finally {
    fake.tables.sf_sessions.length = before;
    fake.tables.sf_messages.length = 0;
  }
});

test('sf new --on, sf stop and sf approve say how soon the machine has them, and that it is offline when it is', async () => {
  const [laptop, mini] = [HERE, MINI].map((id) => fake.tables.sf_machines.find((m) => m.id === id)!);
  const there = fake.tables.sf_sessions.find((r) => r.id === THERE)!;
  const start = ['new', 'claude', '--on', 'mini', '--dir', '/home/dev/acme-app', 'do the thing'];
  const json = async (...args: string[]) => {
    const r = await sf(...args, '--json');
    assert.equal(r.code, 0, `sf ${args.join(' ')}: ${r.err}`);
    return JSON.parse(r.out);
  };
  // What the session there waits on, as its machine reports it.
  Object.assign(there, { state: 'waiting', state_at: ago(1) });
  await new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl)
    .insert('sf_live', sealEvent(keys, { privateKey: miniKey.privateKey, publicKey: miniPublic }, MINI, THERE, { k: 'waiting', what: 'approval', request: 'r1', text: 'Bash: npm test' }));
  try {
    const request = (await json('status', THERE)).waiting.request;
    const soon = { pickupSeconds: 60, text: 'mini should answer within seconds (about a minute if Realtime doesn\'t reach it).' };
    for (const args of [start, ['stop', THERE], ['approve', THERE, '--request', request]]) {
      const out = await json(...args);
      assert.deepEqual([out.state, out.machine, out.expect], ['sent', 'mini', soon], `sf ${args.join(' ')}`);
    }

    mini.last_seen = ago(7 * 24 * 60);
    const late = (lasts: string) => ({ pickupSeconds: null, text: `mini is offline (last seen 7d ago), so this waits until it is back (kept for ${lasts}).` });
    assert.deepEqual((await json(...start)).expect, late('a day'));
    assert.deepEqual((await json('stop', THERE)).expect, late('15 minutes'));
    // An approval is kept as long as a stop, not as long as a message.
    assert.deepEqual((await json('approve', THERE, '--request', request)).expect, late('15 minutes'));
    assert.match((await json('send', THERE, 'hello')).expect.text, /^mini is offline \(last seen 7d ago\), so the message waits until it is back \(kept for 24 hours\)\.$/);
    // And for a person: one line on what was asked, one on when, one on where the reply is.
    assert.equal((await sf(...start)).out, `Asked mini to start claude in /home/dev/acme-app.\n${late('a day').text}\nThe reply: sf replies --wait 10\n`);
    assert.match((await sf('stop', THERE)).out, /^Asked mini to stop \w+\.\nmini is offline \(last seen 7d ago\), so this waits until it is back \(kept for 15 minutes\)\.\nThe reply: /);
    assert.deepEqual(fake.tables.sf_commands.map((c) => c.target_machine), Array(9).fill(MINI), 'each was queued all the same');
    // One its machine never picked up can be taken back, once, and only by its id; one it has is there to stay.
    const { message } = await json('send', THERE, 'never mind');
    assert.match((await json('replies')).find((r: any) => r.message === message).text, new RegExp(`sf stop ${message}`));
    assert.deepEqual(await json('stop', message), { message, machine: 'mini', state: 'taken back' });
    assert.ok(!fake.tables.sf_commands.some((c) => c.id === message));
    assert.match((await sf('stop', message)).err, /No session/);
    const taken = await json('send', THERE, 'on its way');
    fake.tables.sf_commands.find((c) => c.id === taken.message)!.status = 'running';
    assert.match((await sf('stop', taken.message)).err, /Too late: mini has it already/);
    assert.ok(fake.tables.sf_commands.some((c) => c.id === taken.message));
    mini.last_seen = ago(0);
    assert.match((await json('stop', (await json('send', THERE, 'too quick')).message)).note, /^mini is on, so it may have started/);
    // This machine is the one asking, so it is on, whenever it last checked in.
    laptop.last_seen = ago(60);
    assert.deepEqual((await json('stop', CLAUDE_ID)).expect, { pickupSeconds: 60, text: 'This machine should answer within seconds (about a minute if Realtime doesn\'t reach it).' });
  } finally {
    laptop.last_seen = ago(0);
    mini.last_seen = ago(1);
    Object.assign(there, { state: undefined, state_at: undefined });
    fake.tables.sf_commands.length = 0;
    fake.tables.sf_live.length = 0;
  }
});

test('--on with the name of no machine says so, with the names there are; a machine with no session yet lists none', async () => {
  const SPARE = 'dddddddd-0000-4000-8000-000000000004';
  fake.tables.sf_machines.push({ id: SPARE, name: 'spare', name_tag: nameTag(keys, SPARE, 'spare'), platform: 'test', last_seen: ago(1), revoked_at: null });
  try {
    const unknown = { out: '', err: 'sf: No machine called "nope". There are: laptop, mini, spare.\n', code: 1 };
    for (const args of [['ls', '--on', 'nope'], ['ls', '--on', 'nope', '--json'], ['search', 'thing', '--on', 'nope'], ['search', 'login', '--local', '--on', 'nope']]) {
      assert.deepEqual(await sf(...args), unknown, `sf ${args.join(' ')}`);
    }
    // In any case, as before.
    assert.match((await sf('ls', '--on', 'MINI')).out, /Remote thing/);
    assert.match((await sf('ls', '--on', 'laptop')).out, /Fix the login bug/);
    assert.deepEqual(await sf('ls', '--on', 'spare'), { out: 'No sessions found.\n', err: '', code: 0 });
    assert.deepEqual(JSON.parse((await sf('ls', '--on', 'spare', '--json')).out), []);
  } finally {
    fake.tables.sf_machines.pop();
  }
});

test('sf sync allow for a session of another machine says where to run it, and allows nothing', async () => {
  const all = JSON.parse((await sf('ls', '--all', '--json')).out) as { id: string; machine?: string; nativeId: string }[];
  const there = all.find((e) => e.machine === 'mini')!;
  const mine = all.find((e) => !e.machine)!;
  const upload = () => JSON.parse(readFileSync(path.join(state, 'supabase.json'), 'utf8')).upload;
  const elsewhere = `sf: ${there.id} is a session of mini, and its transcript is there. On that machine: sf sync allow ${there.nativeId}`;
  // By the id sf ls --all gives it and by its id in Supabase, alone and after one of this machine.
  assert.deepEqual(await sf('sync', 'allow', there.id), { out: '', err: `${elsewhere}\n`, code: 1 });
  assert.deepEqual(await sf('sync', 'allow', mine.id, THERE, '--remove'), { out: '', err: `${elsewhere} --remove\n`, code: 1 });
  assert.equal(upload(), undefined);
  assert.match((await sf('sync', 'allow', 'nope')).err, /^sf: No session "nope"\. Run "sf ls --all"/);

  assert.match((await sf('sync', 'allow', mine.id)).out, /its whole transcript goes up with the next sync/);
  assert.deepEqual(upload().allow.map((p: string) => path.basename(p)), [`${CLAUDE_ID}.jsonl`]);
  assert.match((await sf('sync', 'allow', mine.nativeId, '--remove')).out, /follows sf sync set again/);
  assert.deepEqual(upload().allow, []);
});
