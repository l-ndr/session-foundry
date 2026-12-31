import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { brotliCompressSync } from 'node:zlib';
import { handle, OPS } from '../../setup/supabase/functions/sf-api/index.js';
import { mcpBridge } from '../src/mcp.js';
import { TOOLS } from '../../setup/supabase/functions/sf-api/tools.js';
import { shortHash } from '../src/util.js';
import { fakeSupabase } from './fake-supabase.js';

// The sf-api Edge Function run in Node against the fake Supabase: the same
// operations through REST, through MCP, and through sf mcp's stdio pipe.

const fake = fakeSupabase();
globalThis.fetch = fake.impl;
const env = { url: 'http://sb.test', anonKey: 'anon' };
const now = new Date().toISOString();
const p1 = (o: unknown) => 'p1.' + JSON.stringify(o);

fake.tables.sf_machines.push(
  { id: 'm1', owner_id: 'user-1', name: 'mini', platform: 'darwin', last_seen: now, cpus: 8, load1: 1.5, mem_free_pct: 40 },
  { id: 'm2', owner_id: 'user-1', name: 'laptop', platform: 'linux', last_seen: '2026-01-01T00:00:00Z' },
);
fake.tables.sf_sessions.push(
  { id: 'abc123', native_id: 'n-1', machine_id: 'm1', agent: 'claude', account: 'default', meta: p1({ title: 'Fix the login page', cwd: '~/app', gitBranch: 'main', lastMessage: 'done' }), updated_at: '2026-12-18T10:00:00Z', state: 'idle' },
  { id: 'abd999', native_id: 'n-2', machine_id: 'm2', agent: 'codex', account: 'work', meta: p1({ title: 'Write the billing spec' }), updated_at: '2026-12-17T10:00:00Z' },
);
fake.tables.sf_messages.push(
  { session_id: 'abc123', seq: 0, body: p1({ role: 'user', text: 'the login page is broken' }) },
  { session_id: 'abc123', seq: 1, body: p1({ role: 'assistant', text: 'x'.repeat(20_000) }) },
);
fake.tables.sf_files.push({ id: 'f1', session_id: 'abd999', machine_id: 'm2', path: 'docs/billing.md', name: 'h1', size_bytes: 9, updated_at: now });
fake.files.set('user-1/abd999/files/h1', Buffer.concat([Buffer.from('c0.'), brotliCompressSync('# Billing')]));
const big = 'x'.repeat(8000) + 'tail';
fake.tables.sf_files.push({ id: 'f2', session_id: 'abd999', machine_id: 'm2', path: 'docs/big.md', name: 'h2', size_bytes: big.length, updated_at: now });
fake.files.set('user-1/abd999/files/h2', Buffer.concat([Buffer.from('c0.'), brotliCompressSync(big)]));

// Skills are the manager's (sf-api/mcp/manager), Storage links sf's own (REST only), save an app's (save.test.ts); plain MCP lists the rest.
const shared = Object.entries(OPS).filter(([, op]) => !op.manager && !op.rest && !op.app).map(([name]) => name);

const call = (route: string, body?: unknown, auth = 'Bearer at') =>
  handle(new Request(`http://fn.test/sf-api${route}`, { method: body === undefined ? 'GET' : 'POST', headers: auth ? { authorization: auth } : {}, body: body === undefined ? undefined : JSON.stringify(body) }), env);

test('a project cap of one row preserves pagination, status and ambiguous ids', async () => {
  const limited = fakeSupabase(1);
  for (const t of ['sf_machines', 'sf_sessions', 'sf_messages', 'sf_files']) limited.tables[t].push(...fake.tables[t]);
  globalThis.fetch = limited.impl;
  try {
    const result = await (await call('/machines', {})).json();
    assert.deepEqual(result.machines.map((m: any) => m.id), ['m1', 'm2']);
    const page = await (await call('/ls', { n: 1 })).json();
    assert.ok(page.next);
    assert.equal((await (await call('/ls', { before: page.next })).json()).sessions[0].id, 'abd999');
    assert.equal((await (await call('/show', { id: 'abc123', n: 1 })).json()).more, true);
    assert.equal((await (await call('/show', { id: 'abc123' })).json()).messages.length, 2);
    assert.equal((await (await call('/status', { id: 'abc123' })).json()).last_input.text, 'the login page is broken');
    assert.equal((await (await call('/files', {})).json()).files.length, 2);
    assert.equal((await (await call('/search', { text: 'the' })).json()).hits.length, 2);
    assert.match((await (await call('/show', { id: 'ab' })).json()).error, /more than one/);
  } finally {
    globalThis.fetch = fake.impl;
  }
});

test('a machine named web can attach, a saved chat cannot', async () => {
  const machine = fake.tables.sf_machines[0];
  const original = { ...machine };
  const attach = async () => (await (await call('/show', { id: 'abc123' })).json()).session.attach;
  try {
    machine.name = 'web';
    assert.equal(await attach(), 'sf attach abc123');
    machine.platform = 'web';
    assert.equal(await attach(), null);
  } finally {
    Object.assign(machine, original);
  }
});

test('REST: list, read, search and files, as the caller', async () => {
  const ops = await (await call('')).json();
  assert.deepEqual(ops.operations.map((o: any) => o.name), Object.entries(OPS).filter(([, op]) => !op.rest).map(([name]) => name));

  const list = await (await call('/ls', {})).json();
  assert.deepEqual(list.sessions.map((s: any) => [s.id, s.machine, s.title]), [['abc123', 'mini', 'Fix the login page'], ['abd999', 'laptop', 'Write the billing spec']]);
  assert.equal((await (await call('/ls?on=laptop')).json()).sessions.length, 1);

  const machines = (await (await call('/machines', {})).json()).machines;
  assert.deepEqual(machines.map((m: any) => [m.id, m.name, m.online]), [['m1', 'mini', true], ['m2', 'laptop', false]]);

  const one = await (await call('/show', { id: 'abc1' })).json();
  assert.equal(one.more, false);
  assert.equal((await (await call('/show', { id: 'abc1', n: 1 })).json()).more, true);
  assert.equal(one.session.title, 'Fix the login page');
  assert.equal(one.session.attach, 'sf attach abc123');
  assert.equal(one.messages[0].text, 'the login page is broken');
  assert.ok(one.messages[1].text.length < 9000, 'long replies are cut');

  // The short ids sf ls shows: on the session's own machine (no machine name in the hash), and elsewhere.
  for (const short of [shortHash(':claude:default:n-1', 4), shortHash('mini:claude:default:n-1', 5)]) {
    assert.equal((await (await call('/show', { id: short })).json()).session.id, 'abc123', short);
  }

  // status: the last thing asked, the reply to it, and how old that is.
  const st = await (await call('/status', { id: 'abc123' })).json();
  assert.deepEqual([st.last_input.text, st.last_reply.text.length < 9000, st.online, st.session.state], ['the login page is broken', true, true, 'idle']);
  assert.equal(st.age_seconds, null, 'a heartbeat is not an upload');
  fake.tables.sf_sessions[0].synced_at = new Date(Date.now() - 3600_000).toISOString();
  const stale = await (await call('/status', { id: 'abc123' })).json();
  assert.equal(stale.online, true);
  assert.ok(stale.age_seconds >= 3600);
  delete fake.tables.sf_sessions[0].synced_at;

  assert.equal((await (await call('/ls', { account: 'work' })).json()).sessions[0].id, 'abd999');
  assert.equal((await (await call('/search', { text: 'login', on: 'laptop' })).json()).hits.length, 0, 'narrowed to a machine without it');
  const found = await (await call('/search', { text: 'login' })).json();
  assert.equal(found.mode, 'keyword', 'no vectors here, so keywords');
  assert.equal(found.hits[0].session.id, 'abc123');

  assert.deepEqual((await (await call('/files', { id: 'abd' })).json()).files.map((f: any) => f.path).sort(), ['docs/big.md', 'docs/billing.md']);
  assert.equal((await (await call('/files', { id: 'abd999', path: 'billing.md' })).json()).text, '# Billing');
  const first = await (await call('/files', { id: 'abd999', path: 'big.md' })).json();
  assert.deepEqual([first.size, first.text.length, first.next_offset], [8004, 8000, 8000]);
  const rest = await (await call('/files', { id: 'abd999', path: 'big.md', offset: first.next_offset, length: 99999 })).json();
  assert.deepEqual([rest.text, rest.next_offset], ['tail', null]);
});

test('REST: a CLI short id and a different cloud id prefix must not select the wrong session', async () => {
  const native = 'n-19';
  const id = shortHash(`:claude:default:${native}`, 4);
  const [first, second] = fake.tables.sf_sessions;
  fake.tables.sf_sessions.push({ ...first, id: 'd'.repeat(32), native_id: native }, { ...second, id: id.padEnd(32, '0') });
  try {
    const before = fake.requests.length;
    const response = await call('/show', { id });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /more than one/);
    // Both ways to find it by part of an id read by owner first. By id alone, Postgres walks every session of
    // the project in id order, looking for the few this person may read (cli/test/teams.test.ts has the plan).
    assert.match((await (await call('/show', { id: 'ab' })).json()).error, /more than one/);
    const reads = fake.requests.slice(before).filter((r) => r.url.startsWith('/rest/v1/sf_sessions?') && !r.url.includes('&id=eq.'));
    assert.equal(reads.length, 2);
    for (const r of reads) assert.match(r.url, /&order=owner_id\.asc,id\.asc(&|$)/);
  } finally {
    fake.tables.sf_sessions.splice(-2);
  }
});

test('REST: refuses without a sign-in and explains bad input', async () => {
  assert.equal((await call('/ls', {}, '')).status, 401);
  const ambiguous = await call('/show', { id: 'ab' });
  assert.equal(ambiguous.status, 400);
  assert.match((await ambiguous.json()).error, /more than one/);
  assert.equal((await call('/search', {})).status, 400);
  // Any name: an add-on's sessions have its own. It stays one value of the filter.
  assert.equal((await call('/ls', { agent: 'notes&limit=1' })).status, 200);
  assert.ok(fake.requests.some((r) => r.url.includes('agent=eq.notes%26limit%3D1')));
  assert.equal((await call('/nope', {})).status, 404);
  assert.match((await (await call('/ls', { limit: 5 })).json()).error, /no input "limit".*agent, account, on, n/, 'a wrong name is not ignored');
  assert.match((await (await call('/files', { path: 'a.md' })).json()).error, /path needs id/);
  const send = await call('/send', { id: 'abc123', text: 'hi' });
  assert.equal(send.status, 400);
  assert.match((await send.json()).error, /machine's keys.*sf send/);
});

test('a number is a whole one Postgres can hold, and an input is an object: anything else is refused, not passed on', async () => {
  const asked = fake.requests.length;
  for (const before of [1e21, 2 ** 31, -(2 ** 31), 1.5, '1e3', ' 5 ', '0x10', '99999999999', true, [5], { toString: 1 }]) {
    const res = await call('/show', { id: 'abc123', before });
    assert.deepEqual([res.status, (await res.json()).error], [400, 'before must be a whole number, 2147483647 at most.'], JSON.stringify(before));
  }
  for (const input of [[1, 2], 'x', 5]) {
    const res = await call('/show', input);
    assert.deepEqual([res.status, (await res.json()).error], [400, 'The input is a JSON object: {"name": value}.'], JSON.stringify(input));
  }
  assert.ok(!fake.requests.slice(asked).some((r) => r.url.startsWith('/rest/')), 'nothing was asked of the database');
  // The largest and the smallest, and digits as an address gives them.
  for (const before of [2 ** 31 - 1, -(2 ** 31 - 1), '7', '-7']) assert.equal((await call('/show', { id: 'abc123', before })).status, 200, String(before));
  const get = await handle(new Request('http://fn.test/sf-api/show?id=abc123&n=1&before=1', { headers: { authorization: 'Bearer at' } }), env);
  assert.deepEqual((await get.json()).messages.map((m: any) => m.seq), [0]);
});

test('a text input is only so long: a search says its limit, and nothing is asked of the database', async () => {
  const before = fake.requests.length;
  const long = await call('/search', { text: 'word '.repeat(200) + 'x' });
  assert.equal(long.status, 400);
  assert.match((await long.json()).error, /text is too long: 1000 characters at most/);
  assert.match((await (await call('/ls', { account: 'a'.repeat(1001) })).json()).error, /account is too long/);
  assert.ok(!fake.requests.slice(before).some((r) => r.url.startsWith('/rest/')));
  assert.equal((await call('/search', { text: 'login '.repeat(166) + 'page' })).status, 200, '1,000 characters are taken');
  const tool = (await (await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json()).result.tools.find((t: any) => t.name === 'search');
  assert.match(tool.inputSchema.properties.text.description, /1000 characters at most/);
});

test('status and ls: a session at work, with its plan', async () => {
  const s = fake.tables.sf_sessions.find((x) => x.id === 'abc123');
  assert.equal((await (await call('/status', { id: 'abc123' })).json()).progress, null);
  Object.assign(s, { state_at: '2026-12-18T10:00:00Z', progress_at: now, progress: p1({ plan: [{ text: 'read', state: 'done' }, { text: 'write', state: 'doing' }], since: now }) });
  const st = await (await call('/status', { id: 'abc123' })).json();
  assert.deepEqual([st.session.state, st.progress.steps, st.progress.plan[1]], ['running', { done: 1, total: 2 }, { text: 'write', state: 'doing' }]);
  assert.equal((await (await call('/ls', {})).json()).sessions[0].state, 'running');
  // Its turn ended in a question: it waits for its person, for a week.
  const asked = (days: number) => p1({ needs: 'Shall I push?', moved: new Date(Date.now() - days * 86_400_000).toISOString() });
  Object.assign(s, { progress_at: null, progress: asked(1) });
  const waits = await (await call('/status', { id: 'abc123' })).json();
  assert.deepEqual([waits.session.state, waits.progress.needs, waits.progress.moved_at], ['waiting', 'Shall I push?', null]);
  const listed = (await (await call('/ls', {})).json()).sessions[0];
  assert.deepEqual([listed.state, listed.progress.needs], ['waiting', 'Shall I push?']);
  s.progress = asked(8);
  assert.notEqual((await (await call('/status', { id: 'abc123' })).json()).session.state, 'waiting');
  for (const k of ['state_at', 'progress_at', 'progress']) delete s[k];
});

test('a session\'s plan and last message are part of what was said: only for who may read its messages', async () => {
  const { sf_sessions, sf_messages } = fake.tables;
  const plan = p1({ plan: [{ text: 'drop the table', state: 'doing' }], last: 'Bash: psql -c "delete from customers"', since: now });
  // A teammate's session the caller may list and not read: row-level security gives none of its messages.
  sf_sessions.push({ id: 'ffe555', owner_id: 'user-2', native_id: 'n-5', machine_id: 'm1', agent: 'claude', account: 'default', meta: p1({ title: 'Theirs', lastMessage: 'Rotated the key' }), updated_at: now, state: 'running', state_at: now, progress_at: now, progress: plan });
  try {
    const listed = async () => (await (await call('/ls', {})).json()).sessions.find((x: any) => x.id === 'ffe555');
    assert.deepEqual([(await listed()).state, 'progress' in (await listed())], ['running', false]);
    const st = await (await call('/status', { id: 'ffe555' })).json();
    assert.deepEqual([st.session.title, st.progress, st.last_reply], ['Theirs', null, null]);
    const shown = await (await call('/show', { id: 'ffe555' })).json();
    assert.deepEqual([shown.session.last_message, shown.messages], [null, []]);
    assert.doesNotMatch(JSON.stringify([await listed(), st, shown]), /drop the table|delete from|Rotated/);
    // With a grant to read it, its messages are there, and so is the rest.
    sf_messages.push({ session_id: 'ffe555', seq: 0, body: p1({ role: 'user', text: 'rotate the key' }) });
    assert.equal((await listed()).progress.last, 'Bash: psql -c "delete from customers"');
    assert.equal((await (await call('/status', { id: 'ffe555' })).json()).progress.plan[0].text, 'drop the table');
    assert.equal((await (await call('/show', { id: 'ffe555' })).json()).session.last_message, 'Rotated the key');
    // A page from before the first message has none, and is still the same session to the same reader.
    const before = await (await call('/show', { id: 'ffe555', before: 0 })).json();
    assert.deepEqual([before.messages, before.session.last_message], [[], 'Rotated the key']);
  } finally {
    sf_sessions.pop();
    fake.tables.sf_messages = fake.tables.sf_messages.filter((m) => m.session_id !== 'ffe555');
  }
  // Nothing at work on a page: nothing is asked.
  const asked = fake.requests.length;
  await call('/ls', {});
  assert.ok(!fake.requests.slice(asked).some((r) => r.url.includes('sf_readable_sessions')));
});

test('a teammate with a machine of the same name: theirs is not listed as yours, and on takes both, as sf ls does', async () => {
  const { sf_machines, sf_sessions } = fake.tables;
  sf_machines.unshift({ id: 'm9', owner_id: 'user-2', name: 'Laptop', platform: 'linux', last_seen: now });
  sf_sessions.push({ id: 'ffe777', owner_id: 'user-2', native_id: 'n-9', machine_id: 'm9', agent: 'claude', account: 'default', meta: p1({ title: 'Theirs' }), updated_at: '2026-12-16T10:00:00Z' });
  try {
    assert.deepEqual((await (await call('/machines', {})).json()).machines.map((m: any) => m.name), ['mini', 'laptop']);
    assert.deepEqual((await (await call('/ls', { on: 'laptop' })).json()).sessions.map((s: any) => s.id), ['abd999', 'ffe777']);
  } finally {
    sf_machines.shift();
    sf_sessions.pop();
  }
});

test('MCP: the same operations as tools', async () => {
  const rpc = async (method: string, params?: unknown, id: number | null = 1) => call('/mcp', { jsonrpc: '2.0', ...(id !== null && { id }), method, params });
  const init = await (await rpc('initialize', { protocolVersion: '2025-06-18' })).json();
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal((await rpc('notifications/initialized', undefined, null)).status, 202);
  const tools = (await (await rpc('tools/list')).json()).result.tools;
  assert.deepEqual(tools.map((t: any) => t.name), shared);
  assert.deepEqual(tools.find((t: any) => t.name === 'show').inputSchema.required, ['id']);
  const out = (await (await rpc('tools/call', { name: 'machines', arguments: {} })).json()).result;
  assert.equal(out.structuredContent.machines.length, 2);
  const bad = (await (await rpc('tools/call', { name: 'show', arguments: { id: 'zzzz' } })).json()).result;
  assert.equal(bad.isError, true);
  assert.equal((await (await rpc('nope')).json()).error.code, -32601);
  // A name that is no text is an unknown one, not a failure of the server.
  const odd = { toString: 1 };
  assert.deepEqual((await (await rpc('tools/call', { name: odd })).json()).error, { code: -32602, message: 'Unknown tool: {"toString":1}' });
  assert.deepEqual((await (await call('/mcp', { jsonrpc: '2.0', id: 1, method: odd })).json()).error, { code: -32601, message: 'Unknown method: {"toString":1}' });
  const listed = (await (await rpc('tools/call', { name: 'ls', arguments: [1] })).json()).result;
  assert.deepEqual([listed.isError, listed.content[0].text], [true, 'The input is a JSON object: {"name": value}.']);
});

test('sf mcp passes lines through, adds its own tools, and answers each by id', async () => {
  const input = new PassThrough();
  const out: any[] = [];
  const sb = { invoke: async (fn: string, msg: unknown) => (await call(`/${fn.replace('sf-api/', '')}`, msg)).json().catch(() => undefined) };
  const ran: any[] = [];
  const run = async (argv: string[], stdin?: string) => (ran.push([argv, stdin]), argv[0] === 'inbox' ? [] : { state: 'sent' });
  const done = mcpBridge(sb as any, run, { input, write: (s: string) => void out.push(JSON.parse(s)) });
  input.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  input.write('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"send","arguments":{"id":"abc123","text":"--hi","now":true}}}\n');
  input.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"inbox","arguments":{}}}\n');
  input.write('{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"send","arguments":{"id":"abc123"}}}\n');
  input.write('{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"skills_save","arguments":{"text":"x"}}}\n');
  for (const bad of ['null', '5', '[]']) input.write(`${bad}\n`);
  input.end('not json\n');
  await done;
  assert.equal(out.length, 9);
  assert.equal(out.filter((m) => m.error?.code === -32600).length, 3, 'valid JSON that is no request');
  const local = Object.keys(TOOLS).filter((t) => !TOOLS[t].manager);
  assert.deepEqual(out.find((m) => m.id === 1).result.tools.map((t: any) => t.name), [...shared, ...local]);
  assert.deepEqual(out.find((m) => m.id === 2).result.structuredContent, { state: 'sent' });
  assert.deepEqual(ran[0], [['send', '--json', '--now', '--', 'abc123', '--hi'], undefined], 'text is never read as a flag');
  const list = out.find((m) => m.id === 3).result;
  assert.deepEqual([list.content[0].text, list.structuredContent], ['[]', undefined]);
  assert.deepEqual([out.find((m) => m.id === 4).result.isError, out.find((m) => m.id === 4).result.content[0].text], [true, 'text is required.']);
  assert.ok(out.find((m) => m.id === 5).error, 'the skill tools are the manager\'s');
  assert.equal(ran.length, 2);
  assert.equal(out.filter((m) => m.error?.code === -32700).length, 1);
});

test('a short id costs sf mcp one session, and sf-api the few columns its hash is made of', async () => {
  const short = shortHash('mini:claude:default:n-1', 5);
  const reads = async (cloudIdOf?: (s: string) => string | undefined) => {
    const input = new PassThrough();
    const out: any[] = [];
    const from = fake.requests.length;
    const sb = { invoke: async (fn: string, msg: unknown) => (await call(`/${fn.replace('sf-api/', '')}`, msg)).json() };
    const done = mcpBridge(sb as any, async () => ({}), { input, cloudIdOf, write: (s: string) => void out.push(JSON.parse(s)) });
    input.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'status', arguments: { id: short } } }) + '\n');
    await done;
    assert.equal(out[0].result.structuredContent.session.id, 'abc123');
    return fake.requests.slice(from).filter((r) => r.url.startsWith('/rest/v1/sf_sessions?')).map((r) => r.url);
  };
  const known = await reads((s) => (s === short ? 'abc123' : undefined));
  assert.ok(known.length === 1 && known[0].includes('&id=eq.abc123'), known.join('\n'));
  const wide = (await reads()).filter((u) => !u.includes('&id=eq.'));
  assert.ok(wide.length >= 1 && wide.every((u) => !u.includes('meta') && !u.includes('progress')), wide.join('\n'));
});

/** A client of MCP 2026-07-28 on one sf mcp: sends requests, and waits for what comes back. */
function modern(run: (argv: string[]) => Promise<unknown>, watch?: any) {
  const input = new PassThrough();
  const out: any[] = [];
  const sb = { invoke: async (fn: string, msg: any) => (assert.equal(msg.params?._meta, undefined, 'sf-api speaks the older versions'), (await call(`/${fn.replace('sf-api/', '')}`, msg)).json().catch(() => undefined)) };
  const done = mcpBridge(sb as any, run, { input, write: (s: string) => void out.push(JSON.parse(s)), watch, heartbeatMs: 10 });
  const until = async (is: (m: any) => boolean) => {
    for (let i = 0; i < 300; i++) {
      const m = out.find(is);
      if (m) return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`never came; got ${JSON.stringify(out)}`);
  };
  let n = 0;
  const post = (method: string, params: object = {}, extensions?: object, version = '2026-07-28') => {
    const id = ++n;
    const _meta = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': { ...(extensions && { extensions }) } };
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta } }) + '\n');
    return id;
  };
  const ask = async (...a: Parameters<typeof post>) => {
    const id = post(...a);
    return until((m) => m.id === id);
  };
  return { input, out, until, post, ask, end: () => (input.end(), done) };
}

test('sf mcp speaks MCP without a handshake: discover, tools, and versions it lacks', async () => {
  const c = modern(async () => ({ needs: [], active: [] }), async () => undefined);
  const d = (await c.ask('server/discover')).result;
  assert.deepEqual([d.resultType, d.supportedVersions, Object.keys(d.capabilities.extensions)], ['complete', ['2026-07-28'], ['io.modelcontextprotocol/tasks', 'io.modelcontextprotocol/events']]);
  assert.match(d.instructions, /sessions on all their machines[\s\S]*inbox answers/);
  const list = (await c.ask('tools/list')).result;
  assert.deepEqual([list.resultType, list.cacheScope, list.tools.length], ['complete', 'private', shared.length + Object.keys(TOOLS).filter((t) => !TOOLS[t].manager).length]);
  assert.equal((await c.ask('tools/call', { name: 'machines', arguments: {} })).result.structuredContent.machines.length, 2);
  assert.deepEqual((await c.ask('tools/call', { name: 'inbox', arguments: {} })).result.structuredContent, { needs: [], active: [] });
  const old = (await c.ask('tools/list', {}, undefined, '2099-01-01')).error;
  assert.deepEqual([old.code, old.data], [-32022, { supported: ['2026-07-28'], requested: '2099-01-01' }]);
  await c.end();
});

test('tasks: a command to another machine ends with its reply; without tasks it answers at once', async () => {
  const TASKS = { 'io.modelcontextprotocol/tasks': {} };
  let answer!: (list: object[]) => void;
  const looks: string[][] = [];
  const run = async (argv: string[]) => {
    if (argv[0] !== 'replies') return { id: 'k3f9', state: 'sent', message: `cmd-${argv[0]}`, expect: { text: 'It should have the message within seconds.' } };
    looks.push(argv);
    return new Promise<object[]>((ok) => (answer = ok));
  };
  const c = modern(run);
  const plain = (await c.ask('tools/call', { name: 'send', arguments: { id: 'k3f9', text: 'hi' } })).result;
  assert.deepEqual([plain.resultType, plain.structuredContent.state], ['complete', 'sent']);
  assert.equal(looks.length, 0, 'nobody asked for a task: nothing waits');

  const t = (await c.ask('tools/call', { name: 'send', arguments: { id: 'k3f9', text: 'hi' } }, TASKS)).result;
  assert.deepEqual([t.resultType, t.taskId, t.status, t.statusMessage], ['task', 'cmd-send', 'working', 'It should have the message within seconds.']);
  const stop = (await c.ask('tools/call', { name: 'stop', arguments: { id: 'k3f9' } }, TASKS)).result;
  assert.equal((await c.ask('tasks/get', { taskId: t.taskId })).result.status, 'working');
  assert.equal(looks.length, 1, 'one wait for all of them');
  assert.deepEqual((await c.ask('tasks/cancel', { taskId: stop.taskId })).result, { resultType: 'complete' });
  assert.equal((await c.ask('tasks/get', { taskId: stop.taskId })).result.status, 'cancelled');
  answer([{ message: 'cmd-send', id: 'k3f9', state: 'waiting', new: true, waiting: { what: 'approval', text: 'npm publish', request: 'ab12cd34' } }]);
  await new Promise((r) => setTimeout(r, 20));
  const end = (await c.ask('tasks/get', { taskId: t.taskId })).result;
  assert.deepEqual([end.resultType, end.status, end.result.structuredContent.waiting.request], ['complete', 'completed', 'ab12cd34']);
  assert.equal((await c.ask('tasks/get', { taskId: 'nope' })).error.code, -32602);
  await c.end();
});

test('events: a session that needs the user reaches the chat, only while it is subscribed', async () => {
  let say: ((n: object) => void) | undefined;
  let watching = 0;
  const watch = (event: (n: object) => void, signal: AbortSignal) => {
    watching++;
    say = event;
    return new Promise<void>((ok) => signal.addEventListener('abort', () => (watching--, ok())));
  };
  const c = modern(async () => [], watch);
  const list = (await c.ask('events/list')).result;
  assert.deepEqual(list.events.map((e: any) => [e.name, e.delivery]), [['session.needs_you', ['push', 'poll']]]);
  assert.equal((await c.ask('events/stream', { name: 'nope' })).error.code, -32023);
  assert.equal(watching, 0);

  const id = c.post('events/stream', { name: 'session.needs_you', arguments: {}, cursor: null, heartbeatMs: 20 });
  const of = (m: any, what: string) => m.method === `notifications/events/${what}` && m.params._meta['io.modelcontextprotocol/subscriptionId'] === id;
  const active = await c.until((m) => of(m, 'active'));
  assert.equal(active.params.truncated, false);
  say!({ id: 'k3f9', state: 'waiting' });
  const ev = (await c.until((m) => of(m, 'event'))).params;
  assert.deepEqual([ev.name, ev.data.id], ['session.needs_you', 'k3f9']);
  await c.until((m) => of(m, 'heartbeat'));
  c.input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
  for (let i = 0; i < 100 && watching; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(watching, 0, 'nobody is subscribed: it stops listening');

  // From where the last one ended, by asking.
  let p = (await c.ask('events/poll', { name: 'session.needs_you', cursor: active.params.cursor })).result;
  assert.deepEqual([p.events.length, p.truncated, p.hasMore], [1, false, false]);
  p = (await c.ask('events/poll', { name: 'session.needs_you', cursor: ev.cursor })).result;
  assert.deepEqual(p.events, []);
  assert.equal((await c.ask('events/poll', { name: 'session.needs_you', cursor: 'gone0000-5' })).result.truncated, true);
  await c.end();
  assert.equal(watching, 0);
});

test('long-lived tokens: made by a signed-in caller, read as that user, refreshed, revoked by deleting', async () => {
  const withService = { ...env, serviceKey: 'service' };
  const req = (route: string, auth: string, body?: unknown) =>
    handle(new Request(`http://fn.test/sf-api${route}`, { method: 'POST', headers: { authorization: auth }, body: JSON.stringify(body ?? {}) }), withService);

  const made = await (await req('/tokens', 'Bearer at', { name: 'laptop agent' })).json();
  assert.match(made.token, /^sft_[\w-]{43}$/);
  const row = fake.tables.sf_tokens[0];
  assert.equal(row.name, 'laptop agent');
  assert.equal(row.owner_id, 'user-1');
  assert.notEqual(row.token_hash, made.token, 'only the hash is kept');
  assert.equal(row.refresh_token, 'rt-own', 'its own session, not the caller\'s');

  const before = fake.requests.length;
  assert.equal((await req('/machines', `Bearer ${made.token}`)).status, 200);
  const used = fake.requests.slice(before);
  assert.ok(used.some((r) => r.url.startsWith('/rest/v1/sf_machines')));
  assert.ok(!used.some((r) => r.url.startsWith('/auth/v1/token')), 'a fresh access token is used as it is');

  assert.ok(row.last_used_at, 'last used shows even before the first refresh');

  row.expires_at = new Date(0).toISOString();
  assert.equal((await req('/machines', `Bearer ${made.token}`)).status, 200);
  assert.equal(row.refresh_token, 'rt2', 'an old one is refreshed and the new pair kept');
  assert.ok(row.last_used_at);

  assert.equal((await req('/tokens', `Bearer ${made.token}`, { name: 'more' })).status, 403, 'a token makes no tokens');
  assert.equal((await req('/tokens', 'Bearer at', { name: '' })).status, 400);
  // A scope: checked here, kept with the session's id, enforced by the database. Every read starts
  // from the session itself, so a scope that reads sessions lists them too (the example in docs/teams.md).
  const scoped = await (await req('/tokens', 'Bearer at', { name: 'reviewer', scope: { projects: ['payments'], actions: ['sf:ReadSession'] } })).json();
  assert.deepEqual(scoped.scope, { projects: ['payments'], actions: ['sf:ReadSession', 'sf:ListSessions'] });
  const srow = fake.tables.sf_tokens.find((t) => t.name === 'reviewer');
  assert.equal(srow.session_id, 'sess-own');
  assert.deepEqual(srow.scope, scoped.scope);
  assert.equal((await req('/tokens', 'Bearer at', { name: 'bad', scope: { projects: ['Not A Name'] } })).status, 400);
  assert.equal((await req('/tokens', 'Bearer at', { name: 'bad', scope: {} })).status, 400);
  const actionsOf = async (actions: string[]) => (await (await req('/tokens', 'Bearer at', { name: 'narrow', scope: { actions } })).json()).scope.actions;
  assert.deepEqual(await actionsOf(['sf:Read*']), ['sf:Read*', 'sf:ListSessions']);
  assert.deepEqual(await actionsOf(['sf:ReadFiles', 'sf:List*']), ['sf:ReadFiles', 'sf:List*']);
  assert.deepEqual(await actionsOf(['sf:*']), ['sf:*']);
  assert.deepEqual(await actionsOf(['sf:ReadSkill', 'sf:ListMachines']), ['sf:ReadSkill', 'sf:ListMachines'], 'neither reads a session');
  assert.deepEqual(await actionsOf(['sf:SaveSession']), ['sf:SaveSession'], 'a token that only saves lists nothing');
  // An action the database does not know would allow nothing, and nothing would say so.
  const rows = fake.tables.sf_tokens.length;
  for (const unknown of ['sf:Nonsense', 'sf:ReadSessions', 'sf:?', 'sf:*x*y*z*x*y*z*x*y*z*x*y*z*x*y*z*x*y*z*q']) {
    const res = await req('/tokens', 'Bearer at', { name: 'bad', scope: { actions: ['sf:ReadSession', unknown] } });
    assert.equal(res.status, 400, unknown);
    assert.ok((await res.json()).error.startsWith(`No action matches ${unknown}. --action takes: sf:ListSessions, sf:ReadSession, `), unknown);
  }
  assert.equal(fake.tables.sf_tokens.length, rows);
  // A person has only so many: each is a session in Supabase Auth.
  const filler = Array.from({ length: 50 - rows }, (_, i) => ({ id: `filler-${i}`, owner_id: 'user-1', name: `filler ${i}` }));
  fake.tables.sf_tokens.push(...filler);
  const asked = fake.requests.length;
  const full = await req('/tokens', 'Bearer at', { name: 'one more' });
  assert.equal(full.status, 400);
  assert.match((await full.json()).error, /You have 50 tokens, the most a person can: sf trust lists them, and sf trust rm <name> removes one\./);
  assert.ok(!fake.requests.slice(asked).some((r) => r.url.startsWith('/auth/v1/admin')), 'no session was made for it');
  fake.tables.sf_tokens = fake.tables.sf_tokens.filter((t) => !filler.includes(t));
  assert.equal((await req('/tokens', 'Bearer at', { name: 'the fiftieth' })).status, 200);
  assert.equal(fake.tables.sf_tokens.find((t) => t.name === 'laptop agent').scope, null);
  row.last_used_at = new Date(Date.now() - 91 * 86_400_000).toISOString();
  assert.equal((await req('/machines', `Bearer ${made.token}`)).status, 401, 'unused for 90 days: expired');
  row.last_used_at = new Date().toISOString();
  fake.tables.sf_tokens.length = 0;
  assert.equal((await req('/machines', `Bearer ${made.token}`)).status, 401, 'revoked');
  assert.equal((await req('/machines', 'Bearer sft_made-up')).status, 401);
});

test('a token whose sign-in was ended is refused and no longer listed; a refresh that only failed keeps it', async () => {
  const withService = { ...env, serviceKey: 'service' };
  const req = (auth: string) => handle(new Request('http://fn.test/sf-api/machines', { method: 'POST', headers: { authorization: auth }, body: '{}' }), withService);
  const made = await (await handle(new Request('http://fn.test/sf-api/tokens', { method: 'POST', headers: { authorization: 'Bearer at' }, body: JSON.stringify({ name: 'ended' }) }), withService)).json();
  const row = () => fake.tables.sf_tokens.find((t) => t.name === 'ended');
  // Auth's answer to a refresh, once the access token has run out.
  let answer = 503;
  globalThis.fetch = (async (url: any, init: any) => (String(url).includes('/auth/v1/token') ? new Response('{}', { status: answer }) : fake.impl(url, init))) as typeof fetch;
  try {
    row().expires_at = new Date(0).toISOString();
    assert.equal((await req(`Bearer ${made.token}`)).status, 401, 'Auth is down');
    assert.ok(row(), 'which may pass: the token is kept');
    // sf trust rm ended every other sign-in, this token's too: Auth takes its refresh token no more.
    answer = 400;
    assert.equal((await req(`Bearer ${made.token}`)).status, 401);
    assert.equal(row(), undefined, 'sf trust no longer lists it');
    assert.equal((await req(`Bearer ${made.token}`)).status, 401);
  } finally {
    globalThis.fetch = fake.impl;
  }
});

test('team sessions: who they belong to, and files and transcripts only through the audited check', async () => {
  const p1team = { id: 'tm1', owner_id: 'user-2', team_id: 't1', project: 'payments', native_id: 'n-9', machine_id: 'm9', agent: 'claude', account: 'default', meta: p1({ title: 'Refund flow', file: 'n-9.jsonl' }), updated_at: '2026-12-19T10:00:00Z', chunks: p1(['c0']) };
  fake.tables.sf_sessions.push(p1team);
  fake.tables.sf_files.push({ id: 'f9', session_id: 'tm1', machine_id: 'm9', path: 'docs/refunds.md', name: 'h9', size_bytes: 9, updated_at: now });
  fake.files.set('user-2/tm1/files/h9', Buffer.concat([Buffer.from('c0.'), brotliCompressSync('# Refunds')]));
  fake.files.set('user-2/tm1/c0', Buffer.from('x'));
  fake.team.directory = { people: { 'user-2': 'dan@example.test' }, teams: { t1: 'acme' } };
  const withService = { ...env, serviceKey: 'service' };
  const as = (route: string, body: unknown) =>
    handle(new Request(`http://fn.test/sf-api${route}`, { method: 'POST', headers: { authorization: 'Bearer at' }, body: JSON.stringify(body) }), withService);

  const listed = (await (await as('/ls', {})).json()).sessions.find((s: any) => s.id === 'tm1');
  assert.deepEqual([listed.owner, listed.team, listed.project, listed.attach], ['dan@example.test', 'acme', 'payments', null]);
  const mine = (await (await as('/ls', {})).json()).sessions.find((s: any) => s.id === 'abc123');
  assert.equal(mine.owner, undefined, 'your own sessions read as before');

  // Not granted: refused, and no file is fetched.
  const refused = await (await as('/files', { id: 'tm1', path: 'refunds.md' })).json();
  assert.match(refused.error, /Not allowed: sf:ReadFiles/);
  assert.match((await (await as('/storage_links', { id: 'tm1' })).json()).error, /Not allowed: sf:ReadTranscript/);
  assert.match((await (await as('/storage_links', { id: 'tm1', file: 'h9' })).json()).error, /Not allowed: sf:ReadFiles/);

  fake.team.reads.set('tm1 sf:ReadFiles', 'user-2');
  fake.team.reads.set('tm1 sf:ReadTranscript', 'user-2');
  assert.equal((await (await as('/files', { id: 'tm1', path: 'refunds.md' })).json()).text, '# Refunds');
  const fetched = fake.requests.filter((r) => r.url.startsWith('/storage/v1/object/sf-traces/user-2/'));
  assert.equal(fetched.length, 1);
  const links = await (await as('/storage_links', { id: 'tm1' })).json();
  assert.deepEqual(links, { file: 'n-9.jsonl', links: ['http://sb.test/storage/v1/object/sign/sf-traces/user-2/tm1/c0?token=t'] });
  assert.deepEqual((await (await as('/storage_links', { id: 'tm1', file: 'h9' })).json()).links, ['http://sb.test/storage/v1/object/sign/sf-traces/user-2/tm1/files/h9?token=t']);

  // Your own go through it too: a narrow token (--action sf:ListSessions) lists a session, but gets no file of it.
  const own = { ...p1team, id: 'own1', owner_id: 'user-1', team_id: null };
  fake.tables.sf_sessions.push(own);
  fake.files.set('user-1/own1/c0', Buffer.from('x'));
  assert.equal((await (await as('/storage_links', { id: 'own1' })).json()).links.length, 1);
  own.meta = p1({ local: true });
  assert.match((await (await as('/storage_links', { id: 'own1' })).json()).error, /whole transcript is not in the cloud/);
  own.meta = p1team.meta;
  fake.team.reads.set('own1 sf:ReadTranscript', null);
  assert.match((await (await as('/storage_links', { id: 'own1' })).json()).error, /Not allowed: sf:ReadTranscript.*this token/);
  fake.tables.sf_sessions.splice(fake.tables.sf_sessions.indexOf(own), 1);

  // Names come from rows their owners write: one that leads out of the session's folder is refused before the service role asks for it.
  const before = fake.requests.length;
  fake.tables.sf_files.push({ id: 'f10', session_id: 'tm1', machine_id: 'm9', path: 'docs/evil.md', name: '../../../user-1/abd999/files/h1', size_bytes: 9, updated_at: now });
  assert.match((await (await as('/files', { id: 'tm1', path: 'evil.md' })).json()).error, /a name sf does not write/);
  assert.match((await (await as('/storage_links', { id: 'tm1', file: '../../../user-1/abd999/files/h1' })).json()).error, /a name sf does not write/);
  for (const bad of ['../../user-1/abd999/files/h1', '..', 'a%2f..%2fb', 'a?b', 'a\\b']) {
    p1team.chunks = p1(['c0', bad]);
    assert.match((await (await as('/storage_links', { id: 'tm1' })).json()).error, /a name sf does not write/, bad);
  }
  assert.ok(!fake.requests.slice(before).some((r) => r.url.startsWith('/storage/')), 'nothing was asked of Storage');
  fake.tables.sf_files.pop();
  fake.tables.sf_sessions.splice(fake.tables.sf_sessions.indexOf(p1team), 1);
});

test('a shared project can limit how often each person calls; without a limit nothing is counted', async () => {
  const as = (limited: typeof env & { perMinute?: number }, body: unknown = {}, route = '/ls') =>
    handle(new Request(`http://fn.test/sf-api${route}`, { method: 'POST', headers: { authorization: 'Bearer at' }, body: JSON.stringify(body) }), limited);
  fake.calls.count = 0;
  assert.equal((await as(env)).status, 200);
  assert.equal(fake.calls.count, 0);
  const limited = { ...env, perMinute: 2 };
  assert.deepEqual([(await as(limited)).status, (await as(limited)).status], [200, 200]);
  const over = await as(limited);
  assert.equal(over.status, 429);
  assert.ok(Number(over.headers.get('retry-after')) >= 1);
  assert.match((await over.json()).error, /2 a minute/);
  assert.equal((await as(limited, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, '/mcp')).status, 429, 'MCP counts too');
});

test('the service key: a legacy one also as Bearer, a new one only as apikey, which is all Supabase takes', async () => {
  for (const [serviceKey, bearer] of [['eyJlegacy', 'Bearer eyJlegacy'], ['sb_' + 'secret_x', null]] as const) {
    const seen: Headers[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_: any, init: any) => (seen.push(new Headers(init.headers)), Response.json([]))) as typeof fetch;
    try {
      await handle(new Request('http://fn.test/sf-api/ls', { method: 'POST', headers: { authorization: 'Bearer sft_none' }, body: '{}' }), { ...env, serviceKey });
    } finally {
      globalThis.fetch = real;
    }
    assert.deepEqual([seen[0].get('apikey'), seen[0].get('authorization')], [serviceKey, bearer]);
  }
});

test('file pages never split a Unicode character, even when the requested length is one', async () => {
  const key = 'user-1/abd999/files/h2';
  const original = fake.files.get(key)!;
  const text = 'a'.repeat(7999) + '🎉end';
  fake.files.set(key, Buffer.concat([Buffer.from('c0.'), brotliCompressSync(text)]));
  try {
    const page = async (offset: number, length?: number) => (await call('/files', { id: 'abd999', path: 'big.md', offset, length })).json();
    const first = await page(0);
    assert.equal(first.next_offset, 7999);
    const next = await page(first.next_offset, 1);
    assert.equal(next.text, '🎉');
    assert.equal(first.text + next.text + (await page(next.next_offset)).text, text);
  } finally {
    fake.files.set(key, original);
  }
});

test('a stored file that unpacks to more than any document sf uploads is not unpacked', async () => {
  // The file in Storage is its owner's to write, and a teammate may be the one who reads it here.
  const key = 'user-1/abd999/files/h2';
  const original = fake.files.get(key)!;
  const stored = (bytes: number) => Buffer.concat([Buffer.from('c0.'), brotliCompressSync(Buffer.alloc(bytes, 0x61))]);
  const read = () => call('/files', { id: 'abd999', path: 'big.md' });
  const stream = globalThis.DecompressionStream;
  try {
    const bomb = stored(120_000_000);
    assert.ok(bomb.length < 1000, 'a few hundred bytes');
    // Both ways sf-api can unpack one: the web standard's decoder, and node:zlib where that one is missing.
    for (const way of [stream, undefined]) {
      (globalThis as any).DecompressionStream = way;
      fake.files.set(key, bomb);
      const before = process.memoryUsage().rss;
      const res = await read();
      assert.deepEqual([res.status, (await res.json()).error], [400, 'That file unpacks to more than 8 MB, which no document sf uploads does, so it was not read.']);
      assert.ok(process.memoryUsage().rss - before < 100_000_000, 'and most of it was never in memory');
      fake.files.set(key, stored(7_000_000));
      assert.equal((await (await read()).json()).size, 7_000_000, 'the largest a document can be still reads');
    }
  } finally {
    (globalThis as any).DecompressionStream = stream;
    fake.files.set(key, original);
  }
});

test('session pages include ties once and reject malformed cursors', async () => {
  fake.tables.sf_sessions.push({ ...fake.tables.sf_sessions[0], id: 'aaa111' });
  try {
    const first = await (await call('/ls', { n: 1 })).json();
    const rest = await (await call('/ls', { before: first.next })).json();
    assert.deepEqual([...first.sessions, ...rest.sessions].map((s) => s.id), ['abc123', 'aaa111', 'abd999']);
    assert.equal(rest.next, undefined);
    assert.equal((await call('/ls', { before: 'broken' })).status, 400);
    // The cursor has no + in it, which reads as a space in an address: it works pasted into one as it is.
    assert.equal(first.next, '2026-12-18T10:00:00Z~abc123');
    const pasted = await handle(new Request(`http://fn.test/sf-api/ls?before=${first.next}`, { headers: { authorization: 'Bearer at' } }), env);
    assert.deepEqual((await pasted.json()).sessions.map((s: any) => s.id), ['aaa111', 'abd999']);
    // A time that is none never reaches the database, whose refusal would come back as a failure of the server.
    const asked = fake.requests.length;
    for (const time of ['2026', '2026-12-27', '2026-02-30T00:00:00Z', '2026-13-45T99:99:99Z', '0000-01-01T00:00:00Z', '+275760-09-13T00:00:00Z', '10000-01-01T00:00:00Z',
      '2026-12-18T10:00:00+00:00', '2026-12-18T10:00:00 00:00', '2026-12-18T10:00:00.1234567Z', '2026-12-18T10:00:00Z,id.gt.0', 'Infinity', 'infinity BC', '']) {
      const res = await call('/ls', { before: `${time}~abc123` });
      assert.deepEqual([res.status, (await res.json()).error], [400, 'Use the next cursor from ls.'], time);
    }
    assert.ok(!fake.requests.slice(asked).some((r) => r.url.startsWith('/rest/v1/sf_sessions')));
  } finally {
    fake.tables.sf_sessions.pop();
  }
});

test('the cursor of ls is one ls takes, whatever time a session\'s row has', async () => {
  // A row is its owner's to write, and telemetry dates come from elsewhere: Postgres holds all of these.
  const stored: [string, string][] = [
    ['2026-12-18T10:00:00+00:00', '2026-12-18T10:00:00Z'],
    ['2026-12-18T10:00:00.123456+00:00', '2026-12-18T10:00:00.123456Z'],
    ['2026-12-18T10:00:00.5-05:00', '2026-12-18T15:00:00.5Z'],
    ['2027-01-01T01:30:00.000001+02:00', '2026-12-31T23:30:00.000001Z'],
    ['1883-11-18T12:00:00-04:56:02', '1883-11-18T16:56:02Z'],
    ['2026-12-18T10:00:00Z', '2026-12-18T10:00:00Z'],
    ['infinity', 'infinity'],
    ['-infinity', '-infinity'],
    // Years this can't write: the nearest time below that it can, so paging goes on past the row and ends.
    ['10000-01-01T00:00:00+00:00', '9999-12-31T23:59:59.999999Z'],
    ['294276-12-31T23:59:59.999999+00:00', '9999-12-31T23:59:59.999999Z'],
    ['9999-12-31T23:00:00-05:00', '9999-12-31T23:59:59.999999Z'],
    ['0044-03-15T00:00:00+00:00 BC', '-infinity'],
    ['0001-01-01T00:00:00+02:00', '-infinity'],
  ];
  const { sf_sessions } = fake.tables;
  for (const [at, cursor] of stored) {
    sf_sessions.push({ ...sf_sessions[0], id: 'odd2', account: 'odd', updated_at: at }, { ...sf_sessions[0], id: 'odd1', account: 'odd', updated_at: at });
    try {
      const page = await (await call('/ls', { account: 'odd', n: 1 })).json();
      assert.deepEqual([page.sessions[0].updated_at, page.next], [at, `${cursor}~odd2`]);
      assert.equal((await call('/ls', { account: 'odd', before: page.next })).status, 200, page.next);
    } finally {
      sf_sessions.splice(-2);
    }
  }
});

test('MCP expires completed tasks after the advertised lifetime', async (t) => {
  const { Tasks } = await import('../src/mcp-push.js');
  const tasks = new Tasks(async () => [{ message: 'expire', state: 'done' }]);
  const { ttlMs } = tasks.start('expire') as { ttlMs: number };
  await new Promise((ok) => setImmediate(ok));
  const get = () => tasks.handle('tasks/get', { taskId: 'expire' }) as { status: string };
  assert.equal(get().status, 'completed');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + ttlMs);
  assert.throws(get, /No task/);
  tasks.close();
});
