import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

// An app the user connects (the Claude app) that a machine let in: the page that spends the
// code (web/lib/wire.ts), sf-api, which has the app's token and asks, and the machine that acts
// for it (remote/browser.ts, service.ts), against each other over the fake Supabase. What the
// database itself refuses is in setup/test/database.test.ts.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-app-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');

const { APP_TOOLS, TOOLS } = await import('../../setup/supabase/functions/sf-api/tools.js');
const { handle } = await import('../../setup/supabase/functions/sf-api/index.js');
const { browserKey, createBrowserPairing } = await import('../src/remote/browser.js');
const { ensureDeviceKey, loadDeviceKey } = await import('../src/remote/device.js');
const { savePolicy } = await import('../src/remote/policy.js');
const { RemoteService } = await import('../src/remote/service.js');
const { deriveKeys, newContentKey, seal } = await import('../src/sync/crypto.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { Supabase } = await import('../src/sync/supabase.js');
const { fakeSupabase } = await import('./fake-supabase.js');
const lib = ['../../../web/lib', '../../web/lib'].map((p) => path.resolve(import.meta.dirname, p)).find(existsSync)!;
const wire = await import(pathToFileURL(path.join(lib, 'wire.ts')).href);

const MACHINE = 'bbbbbbbb-0000-4000-8000-000000000002';
const OTHER = 'aaaaaaaa-0000-4000-8000-000000000001';
const cfg = { url: 'https://abc.supabase.co', anonKey: 'anon', machineId: MACHINE };
const keys = deriveKeys(newContentKey());
const SCOPE = { actions: ['sf:ListSessions', 'sf:ListMachines'] };

const fake = fakeSupabase();
for (const [id, name] of [[MACHINE, 'mini'], [OTHER, 'laptop']]) fake.tables.sf_machines.push({ id, name, platform: 'test', last_seen: new Date().toISOString(), revoked_at: null });
let offer: any;
const impl = (async (url: any, init: any) => {
  if (!String(url).endsWith('/rpc/sf_pair_create')) return fake.impl(url, init);
  offer = JSON.parse(init.body);
  return Response.json('later');
}) as typeof fetch;
globalThis.fetch = impl;
setSecret('refresh-token', 'rt');
const sb = new Supabase(cfg, impl);
await ensureDeviceKey(sb.api, keys, cfg);
savePolicy({ enabled: true });

const env = { url: cfg.url, anonKey: 'anon', serviceKey: 'service', waitMs: 4000 };
const post = async (route: string, auth: string, body: unknown, e = env) => {
  const res = await handle(new Request(`http://fn.test/sf-api${route}`, { method: 'POST', headers: { authorization: `Bearer ${auth}` }, body: JSON.stringify(body) }), e);
  return { status: res.status, body: (await res.json()) as any };
};
const rpc = async (token: string, method: string, params: object = {}, e = env) => (await post('/mcp', token, { jsonrpc: '2.0', id: 1, method, params }, e)).body;
const call = async (token: string, name: string, input: object = {}, e = env) => {
  const r = await rpc(token, 'tools/call', { name, arguments: input }, e);
  return r.error ? `error: ${r.error.message}` : r.result.isError ? `refused: ${r.result.content[0].text}` : JSON.parse(r.result.content[0].text);
};

/** What the page that connects an app does with the code: the row is the one app_browser_claim makes. */
async function letIn(name = 'Claude') {
  const { code } = await createBrowserPairing({ keys, cfg, sb }, true);
  const s = await wire.codeSecrets(wire.cleanCode(code), true);
  assert.equal(s.id, offer.p_id);
  assert.notEqual((await wire.codeSecrets(wire.cleanCode(code))).id, offer.p_id, "a browser's page finds nothing with an app's code");
  fake.tables.sf_browsers.push({ id: offer.p_browser, name, machine_id: offer.p_machine, sig: offer.p_browser_sig, removed_at: null });
  return { id: offer.p_browser as string, key: (await wire.appKey(s.wrap, offer.p_wrapped_key, offer.p_browser)) as string };
}

const ran: { argv: string[]; chat?: string }[] = [];
const service = (o: object = {}) =>
  new RemoteService(sb, keys, loadDeviceKey()!, MACHINE, {
    sessions: () => [],
    tool: async (argv, _stdin, e) => {
      ran.push({ argv, chat: e?.SF_CHAT });
      if (argv[0] === 'stop') throw new Error('No session "nope".');
      return argv[0] === 'restore' ? [{ id: 'x1', title: `use ghp_${'a1B2'.repeat(9)}` }] : { state: 'sent', message: 'm-1' };
    },
    ...o,
  });
/** Runs `f` with the machine looking for commands meanwhile, as its service does. */
async function awake<T>(svc: InstanceType<typeof RemoteService>, f: () => Promise<T>): Promise<T> {
  let on = true;
  const loop = (async () => {
    while (on) await svc.tick(), await new Promise((ok) => setTimeout(ok, 50));
  })();
  try {
    return await f();
  } finally {
    on = false;
    await loop;
  }
}

test('an app no machine let in only reads, and is told so', async () => {
  const { token } = (await post('/tokens', 'at', { name: 'app Reader', scope: SCOPE })).body;
  const names = (await rpc(token, 'tools/list')).result.tools.map((t: any) => t.name);
  assert.ok(names.includes('ls') && !names.includes('send') && !names.includes('new'));
  assert.match(await call(token, 'send', { id: 'x', text: 'hi' }), /^error: send needs a machine's keys/);
  assert.equal(fake.tables.sf_commands.length, 0);
});

test('an app that a machine let in has the tools for sessions, which that machine runs', async () => {
  const app = await letIn();
  const { token } = (await post('/tokens', 'at', { name: 'app Claude', scope: SCOPE, app })).body;
  const row = fake.tables.sf_tokens.find((t) => t.name === 'app Claude');
  assert.equal(row.app, app.id);
  assert.ok(!JSON.stringify(fake.tables).includes(app.key), 'the key is nowhere in the database but locked');
  assert.ok(!JSON.stringify(fake.tables).includes(token));

  const tools = (await rpc(token, 'tools/list')).result.tools;
  const acts = tools.filter((t: any) => Object.hasOwn(TOOLS, t.name));
  assert.deepEqual(acts.map((t: any) => t.name), ['accounts', 'new', 'send', 'replies', 'inbox', 'approve', 'deny', 'stop', 'rm', 'restore']);
  for (const t of acts) assert.equal(t.annotations.destructiveHint, !t.annotations.readOnlyHint, t.name);
  assert.ok(acts.every((t: any) => !('wait' in t.inputSchema.properties)));
  assert.match((await rpc(token, 'initialize')).result.instructions, /One of the user's machines acts for this app/);

  const svc = service();
  await awake(svc, async () => {
    // Its text is a value, never a flag; and the command knows an agent wrote it (SF_CHAT).
    assert.deepEqual(await call(token, 'send', { id: 'k3f9', text: '--now do it' }), { state: 'sent', message: 'm-1' });
    assert.deepEqual(ran.at(-1), { argv: ['send', '--json', '--', 'k3f9', '--now do it'], chat: `app-${app.id}` });
    assert.equal(await call(token, 'stop', { id: 'nope' }), 'refused: No session "nope".');
    // What only this machine knows leaves it redacted.
    assert.deepEqual(await call(token, 'restore'), [{ id: 'x1', title: 'use [REDACTED:github_token]' }]);
    // The rules of the commands hold: an approval names what the user was shown.
    const n = ran.length;
    assert.match(await call(token, 'approve', { id: 'k3f9' }), /refused: request is required/);
    assert.match(await call(token, 'send', { id: 'k3f9', text: 'x', yes: true }), /refused: send takes no yes/);
    assert.match(await call(token, 'inbox', { wait: 5 }), /refused: inbox takes no wait/);
    assert.equal(ran.length, n, 'none of those ran');
    // Two at once: neither waits for the other, and each runs once.
    await Promise.all([call(token, 'inbox'), call(token, 'replies')]);
    assert.deepEqual(ran.slice(n).map((r) => r.argv[0]).sort(), ['inbox', 'replies']);
  });
  assert.ok(!svc.busy);
  assert.ok(!JSON.stringify(fake.tables.sf_commands).includes('k3f9'), 'what it asked is encrypted');
  // The other tools of sf mcp are not an app's to use.
  assert.match(await call(token, 'upgrade', { on: 'mini' }), /^error: upgrade needs a machine's keys/);
  svc.closeAll();
});

test("the machine holds an app to its tools, its own key and its own machine, whatever sf-api sends", async () => {
  const app = await letIn();
  const browser = { id: randomUUID() };
  const svc = service();
  const n = ran.length;
  const ask = async (command: object, o: { target?: string; key?: Buffer; from?: string } = {}) => {
    const id = randomUUID();
    const from = o.from ?? app.id;
    const e = { command, issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const body = seal(o.key ?? browserKey(keys, from, true), Buffer.from(JSON.stringify(e)), `sf-bcmd-v1:${id}:${from}:${MACHINE}`).toString('base64');
    fake.tables.sf_commands.push({ id, target_machine: MACHINE, sender_browser: from, sig: '', body, status: 'queued', created_at: new Date().toISOString() });
    await svc.tick();
    while (svc.busy) await new Promise((ok) => setTimeout(ok, 20));
    const row = fake.tables.sf_commands.find((r) => r.id === id);
    const key = await crypto.subtle.importKey('raw', new Uint8Array(browserKey(keys, from, true)), 'AES-GCM', false, ['decrypt']);
    return `${row.status}: ${await wire.openResult({ id: from, key }, row)}`;
  };
  for (const name of ['upgrade', 'accounts_login', 'skills_save', 'constructor', '__proto__']) assert.match(await ask({ kind: 'tool', name, input: {} }), /failed: An app can't ask for that/, name);
  // None of a browser's or a machine's commands, nor a browser's key.
  for (const kind of ['screen', 'send', 'start', 'login', 'team', 'upgrade']) assert.equal(await ask({ kind }), `rejected: an app can't send ${kind}`);
  assert.match(await ask({ kind: 'tool', name: 'restore', input: {} }, { key: browserKey(keys, app.id) }), /bad signature/);
  // Only the machine that made its code acts for it. (This folder's device key stands for the laptop's.)
  const { code } = await createBrowserPairing({ keys, cfg: { ...cfg, machineId: OTHER }, sb }, true);
  assert.ok(code);
  fake.tables.sf_browsers.push({ id: offer.p_browser, name: 'Claude', machine_id: OTHER, sig: offer.p_browser_sig, removed_at: null });
  assert.equal(await ask({ kind: 'tool', name: 'restore', input: {} }, { from: offer.p_browser }), 'rejected: another machine let that app in');
  savePolicy({ enabled: false });
  assert.match(await ask({ kind: 'tool', name: 'restore', input: {} }), /turned off on this machine/);
  savePolicy({ enabled: true });
  assert.equal(ran.length, n, 'nothing ran');
  assert.equal(await ask({ kind: 'tool', name: 'restore', input: {} }), 'done: [{"id":"x1","title":"use [REDACTED:github_token]"}]');
  // A browser asks for no tool.
  await createBrowserPairing({ keys, cfg, sb });
  Object.assign(browser, { id: offer.p_browser });
  fake.tables.sf_browsers.push({ id: browser.id, name: 'Safari on Mac', machine_id: MACHINE, sig: offer.p_browser_sig, removed_at: null });
  await ask({ kind: 'tool', name: 'restore', input: {} }, { from: browser.id, key: browserKey(keys, browser.id) });
  assert.equal(ran.length, n + 1);
  fake.tables.sf_browsers.find((b) => b.id === app.id).removed_at = new Date().toISOString();
  assert.match(await ask({ kind: 'tool', name: 'restore', input: {} }), /^rejected: /);
  assert.equal(ran.length, n + 1);
  svc.closeAll();
});

test('when its machine is off, silent or gone, the app hears which, and nothing is left to happen later', async () => {
  const app = await letIn();
  const { token } = (await post('/tokens', 'at', { name: 'app Two', scope: SCOPE, app })).body;
  const before = fake.tables.sf_commands.length;
  const machine = fake.tables.sf_machines.find((m) => m.id === MACHINE);
  machine.last_seen = '2026-01-01T00:00:00Z';
  assert.match(await call(token, 'inbox'), /^refused: mini is off or asleep/);
  machine.last_seen = new Date().toISOString();
  assert.match(await call(token, 'inbox', {}, { ...env, waitMs: 600 }), /^refused: mini didn't answer in time/);
  assert.equal(fake.tables.sf_commands.length, before, 'it is taken back');
  fake.tables.sf_browsers = fake.tables.sf_browsers.filter((b) => b.id !== app.id); // removed: its owner no longer sees the row
  assert.match(await call(token, 'inbox'), /^refused: The machine that let this app in is gone/);
  assert.ok((await call(token, 'machines')).machines.length, 'it still reads');
  // A token can be made to act only with an app that is the caller's.
  assert.equal((await post('/tokens', 'at', { name: 'app x', app })).status, 400);
  assert.equal((await post('/tokens', 'at', { name: 'app x', app: { id: 'x', key: 'y' } })).status, 400);
});

test('the command itself runs on the machine, as sf mcp there runs it', async () => {
  const app = await letIn();
  const { token } = (await post('/tokens', 'at', { name: 'app Real', scope: SCOPE, app })).body;
  const svc = service({ tool: undefined });
  assert.deepEqual(await awake(svc, () => call(token, 'accounts', {}, { ...env, waitMs: 60_000 })).then((x: any) => typeof x), 'string', 'this folder is not signed in for sf itself');
  assert.ok(Object.keys(APP_TOOLS).length);
  svc.closeAll();
});
