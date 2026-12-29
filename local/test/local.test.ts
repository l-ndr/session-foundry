import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// sf local without the web app: sf's own uploader fills the database, and what
// the app asks for comes back, through the same requests both make.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-local-'));
const home = path.join(tmp, 'home');
Object.assign(process.env, { SF_STATE_DIR: path.join(tmp, 'state'), SF_HOME_OVERRIDE: home, SF_CREDSTORE: 'file', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' });
delete process.env.SF_SUPABASE_URL;
delete process.env.SF_SUPABASE_ANON_KEY;

const { nativePush } = await import('../../cli/src/sync/engine.js');
const { sfStateDir } = await import('../../cli/src/util.js');
const { openDb } = await import('../src/db.js');
const { project } = await import('../src/local.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const json = (...file: string[]) => JSON.parse(readFileSync(path.join(root, ...file), 'utf8'));

const cwd = path.join(tmp, 'work');
const id = '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6';
const folder = path.join(home, '.claude', 'projects', '-work');
const transcript = path.join(folder, `${id}.jsonl`);
const secret = 'sk-ant-api03-' + 'b'.repeat(95);
const doc = path.join(cwd, 'docs', 'plan.md');
let parent: string | null = null;
let n = 0;
const line = (type: string, content: unknown) => {
  const uuid = `u${++n}`;
  const out = JSON.stringify({ parentUuid: parent, uuid, sessionId: id, cwd, gitBranch: 'main', timestamp: new Date(Date.now() - 60_000 + n * 1000).toISOString(), type, message: { role: type, ...(type === 'assistant' && { id: uuid, model: 'claude-test' }), content } });
  parent = uuid;
  return out + '\n';
};
mkdirSync(folder, { recursive: true });
mkdirSync(path.dirname(doc), { recursive: true });
writeFileSync(doc, '# Plan\n\nQuokkas first.\n');
writeFileSync(transcript, [
  line('user', `Plan the zebra migration, the key is ${secret}`),
  line('assistant', [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: doc, content: '# Plan\n\nQuokkas first.\n' } }]),
  line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]),
  line('assistant', [{ type: 'text', text: 'The plan, "one, two", is in docs/plan.md.' }]),
].join(''));

mkdirSync(sfStateDir(), { recursive: true });
const files = path.join(tmp, 'files');
const db = await openDb(path.join(root, 'package.json'));
const local = await project(db, files);
after(async () => {
  await local.close();
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const token = local.session().access_token;
const ask = (route: string, o: { method?: string; body?: unknown; as?: string; prefer?: string } = {}) =>
  fetch(local.url + route, {
    method: o.method ?? (o.body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json', ...(o.as !== '' && { authorization: `Bearer ${o.as ?? token}` }), ...(o.prefer && { prefer: o.prefer }) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
const api = async (op: string, body: unknown = {}) => (await ask(`/functions/v1/sf-api/${op}`, { body })).json() as Promise<any>;

test('the uploader fills it, and the app reads it back with secrets removed', async () => {
  const r = await nativePush({});
  assert.deepEqual([r.sessions, r.failed, r.files], [1, [], 1]);
  const { sessions } = await api('ls');
  assert.equal(sessions.length, 1);
  const [s] = sessions;
  assert.match(s.title, /zebra/);
  assert.equal(s.attach, null, 'nothing here can attach');
  assert.equal(s.ref, id, 'a terminal knows it by the id of the agent');
  const { messages, session } = await api('show', { id: s.id });
  assert.deepEqual(messages.map((m: any) => m.role), ['user', 'assistant']);
  // What sf-api asks the database before it shows a last message or a plan, and before it makes a token.
  assert.match(session.last_message, /docs\/plan\.md/);
  assert.deepEqual(await (await ask('/rest/v1/rpc/sf_readable_sessions', { body: { sessions: [s.id, 'none'] } })).json(), [{ id: s.id }]);
  assert.ok((await (await ask('/rest/v1/rpc/sf_actions', { body: {} })).json()).includes('sf:ListSessions'));
  assert.doesNotMatch(JSON.stringify(messages), new RegExp(secret));
  assert.equal((await api('status', { id: s.id })).online, true);
  assert.equal((await (await ask('/rest/v1/rpc/app_now', { body: { team_name: null, project_name: null } })).json())[0].ref, id);
  const page = await (await ask('/rest/v1/rpc/app_session', { body: { session: s.id, before: null } })).json() as any;
  assert.deepEqual([page.session.ref, page.session.attach, page.messages.length, page.files.length, page.more, page.online], [id, null, 2, 1, false, true]);

  const found = await api('search', { text: 'zebra' });
  assert.deepEqual([found.mode, found.hits.map((h: any) => h.session.id)], ['keyword', [s.id]]);
  assert.equal((await api('search', { text: 'walrus' })).hits.length, 0);

  const [f] = (await api('files', { id: s.id })).files;
  assert.match((await api('files', { id: s.id, path: f.path })).text, /Quokkas/);
  const [{ name }] = await (await ask(`/rest/v1/sf_files?select=name&session_id=eq.${s.id}`)).json();
  const [link] = (await api('storage_links', { id: s.id, file: name })).links;
  assert.equal((await fetch(link)).status, 200, 'the link is enough by itself');
  assert.equal((await fetch(link.replace(/.$/, (c: string) => (c === 'A' ? 'B' : 'A')))).status, 400);
  if (process.platform !== 'win32') assert.equal(statSync(files).mode & 0o077, 0);
});

test('a session that goes on is brought up to date, and one that did not is left alone', async () => {
  assert.equal((await nativePush({})).sessions, 0);
  writeFileSync(transcript, readFileSync(transcript, 'utf8') + line('user', 'Now add the walrus') + line('assistant', [{ type: 'text', text: 'Added.' }]));
  assert.equal((await nativePush({})).sessions, 1);
  assert.equal((await api('search', { text: 'walrus' })).hits.length, 1);
});

test('only with a token it signed, and only by its own address', async () => {
  const [head, body, sig] = token.split('.');
  const later = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), exp: 9e9 })).toString('base64url');
  for (const as of ['', 'x', `${head}.${later}.${sig}`, local.session().refresh_token]) {
    assert.equal((await ask('/rest/v1/sf_sessions?select=id', { as })).status, 401);
    assert.equal((await ask('/functions/v1/sf-api/ls', { as, body: {} })).status, 401);
    assert.equal((await ask('/storage/v1/object/sf-traces/a/b', { as })).status, 401);
    assert.equal((await ask('/auth/v1/user', { as })).status, 401);
  }
  assert.equal((await ask('/auth/v1/verify', { as: '', body: { token_hash: 'guess', type: 'email' } })).status, 403);
  assert.equal((await (await ask('/auth/v1/verify', { as: '', body: { token_hash: local.linkToken, type: 'email' } })).json()).token_type, 'bearer');
  const other = await new Promise((ok, fail) => request({ port: local.port, host: '127.0.0.1', path: '/rest/v1/sf_sessions?select=id', headers: { host: `evil.example:${local.port}`, authorization: `Bearer ${token}` } }, (r) => ok(r.resume().statusCode)).on('error', fail).end());
  assert.equal(other, 404);
});

test('a file outside the folder has no name here', async () => {
  for (const name of ['..%2f..%2fstate%2fsf', '%2e%2e/%2e%2e/key', 'a', 'a/.key']) {
    assert.equal((await ask(`/storage/v1/object/sf-traces/${name}`)).status, 404, name);
    assert.equal((await ask(`/storage/v1/object/sf-traces/${name}`, { body: { x: 1 } })).status, 404, name);
  }
});

test('requests become SQL that takes values only as values', async () => {
  const rows = async (q: string) => (await ask(`/rest/v1/sf_sessions?select=id,native_id&${q}`)).json() as Promise<any>;
  const all = await rows('order=updated_at.desc,id.asc');
  assert.equal(all.length, 1);
  for (const q of [`native_id=eq.${id}`, `native_id=in.("${id}",x)`, `native_id=like.5f0c*`, 'deleted_at=is.null', 'updated_at=not.is.null', 'size_bytes=gt.1',
    `or=(native_id.eq.x,and(agent.eq.claude,updated_at.gt.2020-01-01T00:00:00Z))`]) assert.deepEqual(await rows(q), all, q);
  for (const q of [`native_id=neq.${id}`, `native_id=eq.${encodeURIComponent("' or true --")}`, 'or=(native_id.eq.x,agent.eq.codex)', 'offset=1']) assert.deepEqual(await rows(q), [], q);
  for (const q of ['nope=eq.1', 'id=eval.1', 'order=id;drop', 'limit=x']) assert.equal((await ask(`/rest/v1/sf_sessions?select=id&${q}`)).status, 400, q);
  assert.equal((await ask('/rest/v1/sf_sessions?select=id,(select 1)')).status, 400);
  assert.equal((await ask('/rest/v1/sf_nothing?select=id')).status, 404);
  assert.equal((await ask('/rest/v1/rpc/sf_nothing', { body: {} })).status, 404);
  assert.equal((await ask('/rest/v1/sf_sessions?select=id&limit=1', { prefer: 'count=exact' })).headers.get('content-range'), '0-0/1');
  // The rules of the schema hold here too: this table has no policy.
  assert.equal((await ask('/rest/v1/sf_allowed_emails?select=email')).status, 403);
});

test('ls pages on past a session dated any time Postgres holds, and its cursor works in an address', async () => {
  // A row is its owner's to write, so its time can be any of these. Dated by hand here, newest first.
  const times = ['infinity', '294276-12-31 23:59:59.999999+00', '10000-01-01 00:00:00+00', '2026-12-18 10:00:00.123456+00', '2026-12-18 10:00:00.123455+00',
    '2026-12-18 10:00:00.123455+00', '0044-03-15 00:00:00+00 BC', '-infinity'];
  await db.exec(times.map((t, i) => `insert into public.sf_sessions (id, owner_id, machine_id, agent, account, native_id, meta, updated_at)
    select 'odd${i}', owner_id, machine_id, agent, 'odd', 'odd${i}', meta, '${t}' from public.sf_sessions where native_id = '${id}'`).join(';'));
  try {
    const seen: string[] = [];
    const cursors: string[] = [];
    for (let before: string | undefined, pages = 0; pages < 20; pages++) {
      // Every other page as an address has it, where a + would arrive as a space.
      const res = pages % 2 ? await ask(`/functions/v1/sf-api/ls?account=odd&n=1${before ? `&before=${before}` : ''}`) : await ask('/functions/v1/sf-api/ls', { body: { account: 'odd', n: 1, before } });
      assert.equal(res.status, 200, before);
      const page = await res.json() as any;
      seen.push(...page.sessions.map((s: any) => s.id));
      if (!page.next) break;
      cursors.push((before = page.next as string));
    }
    // Every session with a real date, once, a microsecond apart or at the same one. Past a year the cursor can't
    // write, paging goes on from the nearest it can: by then only rows dated like that are left out.
    assert.deepEqual(seen, ['odd0', 'odd1', 'odd3', 'odd5', 'odd4', 'odd6']);
    assert.deepEqual(cursors, ['infinity~odd0', '9999-12-31T23:59:59.999999Z~odd1', '2026-12-18T10:00:00.123456Z~odd3', '2026-12-18T10:00:00.123455Z~odd5',
      '2026-12-18T10:00:00.123455Z~odd4', '-infinity~odd6']);
  } finally {
    await db.exec(`delete from public.sf_sessions where account = 'odd'`);
  }
});

test('the database opens again as it was left, and takes a newer schema', async () => {
  const dir = path.join(tmp, 'data');
  const first = await openDb(path.join(root, 'package.json'), dir);
  await first.exec(`insert into public.sf_allowed_emails (email) values ('kept@example.test'); update public.sf_local set setup = 'older'`);
  await first.close();
  const again = await openDb(path.join(root, 'package.json'), dir);
  try {
    assert.equal((await again.query(`select 1 from public.sf_allowed_emails where email = 'kept@example.test'`)).rows.length, 1);
    assert.notEqual((await again.query('select setup from public.sf_local')).rows[0].setup, 'older');
    assert.equal((await again.query('select 1 from auth.sessions s join auth.users u on u.id = s.user_id and u.id = s.id')).rows.length, 1);
  } finally {
    await again.close();
  }
});

test('a build that fails takes nothing away, and a new one replaces the one of before', async () => {
  const { once } = await import('../src/install.js');
  const at = path.join(tmp, 'builds');
  const has = (name: string) => statSync(path.join(at, name), { throwIfNoEntry: false }) !== undefined;
  mkdirSync(path.join(at, 'web-old'), { recursive: true });
  mkdirSync(path.join(at, 'web-making')); // one that was stopped halfway
  mkdirSync(path.join(at, 'postgres-old'));
  await assert.rejects(once(at, 'web', 'new', async () => { throw new Error('npm ci failed'); }), /npm ci failed/);
  assert.ok(has('web-old'), 'the build of before is still there');
  const made = await once(at, 'web', 'new', async (dir) => {
    writeFileSync(path.join(dir, 'server.js'), '');
    return dir;
  });
  assert.equal(made, path.join(at, 'web-new'));
  assert.ok(has('web-new/server.js') && has('postgres-old'));
  assert.ok(!has('web-old') && !has('web-making'), 'only the new one is kept');
  assert.equal(await once(at, 'web', 'new', async () => { throw new Error('made twice'); }), made);
});

test('the tests use the database that people download, and the package has what sf local builds from', () => {
  const wants = json('local', 'package.json').dependencies;
  const locked = json('local', 'package-lock.json').packages;
  for (const [name, version] of Object.entries(wants)) {
    assert.equal(json('package.json').devDependencies[name], version);
    assert.equal(locked[`node_modules/${name}`].version, version);
  }
  assert.equal(json('package.json').dependencies, undefined, 'sf itself installs nothing');
});
