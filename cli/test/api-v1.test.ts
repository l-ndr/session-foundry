import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, beforeEach, test } from 'node:test';
import { OPTIONAL, REQUIRED } from '../../api/groups.js';
import { handle, ownSite } from '../../providers/supabase/functions/sf-api/index.js';

// What the sf API on Supabase does in its Edge Function (sf-api/v1.ts): signing in, ending sign-ins, tokens and the
// vector of a search. The rest is the database's (api-functions.test.ts). Supabase is a list of answers here.

const real = globalThis.fetch;
after(() => void (globalThis.fetch = real));
type Asked = { path: string; body: any; authz: string | null };
let asked: Asked[] = [];
/** The headers of each of those. */
let sent: Headers[] = [];
let answers: Record<string, (a: Asked) => { status?: number; body?: unknown; headers?: Record<string, string> }> = {};
const user = { id: 'u1', email: 'first@example.test' };
const session = { access_token: 'at', refresh_token: 'rt', expires_at: 2_000_000_000, user };
beforeEach(() => {
  asked = [];
  sent = [];
  answers = {};
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    const path = url.replace('http://sb.test', '');
    const a = { path, body: init.body ? JSON.parse(String(init.body)) : undefined, authz: new Headers(init.headers).get('authorization') };
    asked.push(a);
    sent.push(new Headers(init.headers));
    const said = answers[Object.keys(answers).find((k) => path.startsWith(k)) ?? '']?.(a) ?? { status: 404, body: {} };
    return new Response(said.body === undefined ? null : JSON.stringify(said.body), { status: said.status ?? 200, headers: said.headers });
  }) as typeof fetch;
});
const env = { url: 'http://sb.test', anonKey: 'public', serviceKey: 'secret', embed: async () => [0.5, 1] };
const ask = async (op: string, body: unknown, token?: string, more = {}) => {
  const res = await handle(new Request(`http://fn.test/sf-api/v1/${op}`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) }), { ...env, ...more });
  return { status: res.status, headers: res.headers, body: (await res.json()) as any };
};

test('discovery lists every required operation, and never a direct way to one that needs Auth', async () => {
  const found: any = await (await handle(new Request('http://fn.test/sf-api/.well-known/session-foundry.json'), env)).json();
  assert.deepEqual([...found.operations].sort(), [...REQUIRED, ...Object.entries(OPTIONAL).flatMap(([, ops]) => ops)].sort());
  const [way] = found.routes;
  for (const op of ['machines_rm', 'store_search', 'logout', 'login_start', 'files_put', 'files_get', 'files_rm', 'live', 'pair_claim', 'trust_token', 'skills_save', 'mcp']) assert.ok(!way.operations.includes(op), op);
  const hosted: any = await (await handle(new Request('http://fn.test/sf-api/.well-known/session-foundry.json'), { ...env, hosted: true })).json();
  assert.deepEqual([found.package, 'package' in hosted], ['session-foundry-provider-supabase', false], 'one that its people do not set up tells none of them to');
  assert.deepEqual([found.base, way.base, way.headers], ['http://sb.test/functions/v1/sf-api/v1/', 'http://sb.test/rest/v1/rpc/sf_api_', { apikey: 'public' }]);
});

test('a project with a domain of its own gives out that one everywhere, and asks at its first', async () => {
  const jwt = ['{"alg":"none"}', '{"sub":"u1","exp":2000000000}', ''].map((x) => Buffer.from(x).toString('base64url')).join('.');
  answers['/auth/v1/otp'] = () => ({ body: {} });
  answers['/rest/v1/rpc/sf_api_ls'] = () => ({ body: { sessions: [] } });
  answers['/rest/v1/rpc/sf_api_files_'] = () => ({ body: { owner: 'u1', names: ['a.gz'], kept: [] } });
  answers['/storage/v1/object/sign/'] = () => ({ body: [{ signedURL: '/get' }] });
  answers['/storage/v1/object/upload/sign/'] = () => ({ body: { url: '/put' } });
  for (const [more, at] of [[{ site: 'https://sf.example' }, 'https://sf.example/'], [{}, 'http://sb.test/']] as const) {
    asked = [];
    const found: any = await (await handle(new Request('http://fn.test/sf-api/.well-known/session-foundry.json'), { ...env, ...more })).json();
    const file = { session_id: 's', what: 'transcript', names: ['a.gz'] };
    const given = [found.base, found.routes[0].base,
      (await ask('login_start', { with: 'google', redirect: 'https://app.example/auth/callback', challenge: 'c'.repeat(43) }, undefined, more)).body.url,
      (await ask('files_get', file, jwt, more)).body.links?.[0].url,
      (await ask('files_put', file, jwt, more)).body.links?.[0].url,
      (await ask('live', { replies: true }, jwt, more)).body.url?.replace(/^ws/, 'http')];
    for (const url of given) assert.ok(url?.startsWith(at), `${url} is not at ${at}`);
    assert.equal((await ask('login_start', { email: 'first@example.test' }, undefined, more)).status, 200);
    assert.ok(asked.length > 4 && asked.every((a) => a.path.startsWith('/')), 'the function asks at the first address');
  }
  assert.deepEqual(['https://sf.example/', 'https://sf.example/a/b', 'http://sf.example', 'sf.example', '', undefined].map(ownSite), ['https://sf.example', 'https://sf.example', ...Array(4).fill(undefined)]);
});

test('Auth counts tries by who tries, where the project has a key that it believes that from', async () => {
  answers['/auth/v1/'] = () => ({ body: session });
  const serviceKey = ['sb', 'secret', 'made-up'].join('_');
  const given = async (more: object, headers: Record<string, string>, op = 'login_renew') => {
    sent = [];
    await handle(new Request(`http://fn.test/sf-api/v1/${op}`, { method: 'POST', headers, body: '{"renew_token":"rt"}' }), { ...env, ...more });
    return sent.map((h) => [h.get('apikey'), h.get('sb-forwarded-for')]);
  };
  assert.deepEqual(await given({ serviceKey }, { 'cf-connecting-ip': '192.0.2.1', 'x-forwarded-for': '203.0.113.9' }), [[serviceKey, '192.0.2.1']]);
  assert.deepEqual(await given({ serviceKey }, { 'x-forwarded-for': '203.0.113.9, 192.0.2.1' }), [[serviceKey, '192.0.2.1']], 'not what the caller put in front');
  assert.deepEqual(await given({ serviceKey }, {}), [['public', null]]);
  assert.deepEqual(await given({}, { 'cf-connecting-ip': '192.0.2.1' }), [['public', null]], 'an older key would be refused');
  assert.deepEqual(await given({ serviceKey }, { 'cf-connecting-ip': '192.0.2.1', authorization: 'Bearer x.e30.' }, 'logout'), [['public', null]], 'with a sign-in it stays the person\'s');
});

test('an email that may not sign in is told so, and too many tries are busy', async () => {
  answers['/auth/v1/otp'] = () => ({ body: {} });
  assert.equal((await ask('login_start', { email: ' first@example.test ' })).status, 200);
  assert.deepEqual(asked[0].body, { email: 'first@example.test', create_user: true });
  answers['/auth/v1/otp'] = () => ({ status: 500, body: { msg: 'Database error saving new user' } });
  const no = await ask('login_start', { email: 'x@example.test' });
  assert.deepEqual([no.status, no.body.code], [403, 'denied']);
  answers['/auth/v1/otp'] = () => ({ status: 429, body: {} });
  const busy = await ask('login_start', { email: 'x@example.test' });
  assert.deepEqual([busy.status, busy.body.code, busy.headers.get('retry-after')], [429, 'busy', '60']);
  answers['/auth/v1/otp'] = () => ({ status: 502, body: {} });
  assert.equal((await ask('login_start', { email: 'x@example.test' })).status, 500, 'a broken Auth is no answer, not a no');
});

test('signing in with a code, with either kind of link, and with a ticket', async () => {
  answers['/auth/v1/verify'] = () => ({ body: session });
  answers['/auth/v1/user'] = () => ({ body: user });
  const out = { access_token: 'at', renew_token: 'rt', expires: '2033-05-18T03:33:20.000Z', person: user };
  assert.deepEqual((await ask('login_finish', { email: user.email, code: '12345 67890' })).body, out);
  assert.deepEqual(asked.pop()!.body, { type: 'email', email: user.email, token: '1234567890' });
  assert.deepEqual((await ask('login_finish', { email: user.email, code: 'https://sb.test/auth/v1/verify?token=h1&type=magiclink' })).body, out);
  assert.deepEqual(asked.pop()!.body, { type: 'magiclink', token_hash: 'h1' });
  assert.deepEqual((await ask('login_finish', { ticket: 'magiclink.h2' })).body, out);
  assert.deepEqual(asked.pop()!.body, { type: 'magiclink', token_hash: 'h2' });
  const opened = await ask('login_finish', { email: user.email, code: 'http://localhost:3000/#access_token=a2&refresh_token=r2&expires_in=60' });
  assert.deepEqual([opened.body.access_token, opened.body.renew_token, opened.body.person], ['a2', 'r2', user]);
  assert.equal(asked.pop()!.authz, 'Bearer a2');
  assert.equal((await ask('login_finish', { email: user.email, code: 'https://example.test/' })).body.code, 'invalid');
  answers['/auth/v1/verify'] = () => ({ status: 403, body: { msg: 'Token has expired or is invalid' } });
  const no = await ask('login_finish', { email: user.email, code: '1' });
  assert.deepEqual([no.status, no.body.code], [403, 'denied']);
});

test('a page signs in with Google and the like, or by the link of an email, and only with its own verifier', async () => {
  const challenge = 'c'.repeat(43);
  const redirect = 'http://127.0.0.1:3000/auth/callback?next=%2Fapp';
  const to = new URL((await ask('login_start', { with: 'google', redirect, challenge })).body.url);
  assert.equal(to.origin + to.pathname, 'http://sb.test/auth/v1/authorize');
  assert.deepEqual(Object.fromEntries(to.searchParams), { provider: 'google', redirect_to: redirect, code_challenge: challenge, code_challenge_method: 's256' });
  assert.equal(new URL((await ask('login_start', { with: 'claude', redirect, challenge })).body.url).searchParams.get('provider'), 'custom:claude');
  for (const bad of [{ with: 'google' }, { with: 'google', redirect }, { with: 'a&b', redirect, challenge }, { email: user.email, redirect }]) assert.equal((await ask('login_start', bad)).body.code, 'invalid');
  assert.equal(asked.length, 0, 'the person goes there, not this function');
  answers['/auth/v1/otp'] = () => ({ body: {} });
  assert.deepEqual((await ask('login_start', { email: user.email, redirect, challenge })).body, {});
  assert.deepEqual(asked.pop(), { path: `/auth/v1/otp?redirect_to=${encodeURIComponent(redirect)}`, authz: null, body: { email: user.email, create_user: true, code_challenge: challenge, code_challenge_method: 's256' } });
  answers['/auth/v1/token?grant_type=pkce'] = (a) => (a.body.code_verifier === 'mine' ? { body: session } : { status: 400, body: {} });
  assert.equal((await ask('login_finish', { code: 'back', verifier: 'mine' })).body.access_token, 'at');
  assert.deepEqual(asked.pop()!.body, { auth_code: 'back', code_verifier: 'mine' });
  assert.equal((await ask('login_finish', { code: 'back', verifier: 'guess' })).body.code, 'denied');
});

test('a renewal that Auth refuses is signed out, and one it could not do is not', async () => {
  answers['/auth/v1/token'] = () => ({ status: 400, body: {} });
  assert.equal((await ask('login_renew', { renew_token: 'old' })).body.code, 'signed_out');
  answers['/auth/v1/token'] = () => ({ status: 503, body: {} });
  assert.equal((await ask('login_renew', { renew_token: 'old' })).status, 500);
});

test('removing a machine marks it and then ends the other sign-ins, and only if it was marked', async () => {
  answers['/rest/v1/rpc/sf_api_machines_rm'] = () => ({ body: {} });
  answers['/auth/v1/logout'] = () => ({ status: 204 });
  assert.equal((await ask('machines_rm', { id: 'm' }, 'at')).status, 200);
  assert.deepEqual(asked.map((a) => a.path), ['/rest/v1/rpc/sf_api_machines_rm', '/auth/v1/logout?scope=others']);
  asked = [];
  answers['/auth/v1/logout'] = () => ({ status: 500, body: {} });
  assert.equal((await ask('machines_rm', { id: 'm' }, 'at')).status, 500, 'not done until the sign-ins have ended');
  asked = [];
  answers['/rest/v1/rpc/sf_api_machines_rm'] = () => ({ status: 404, body: { code: 'not_found', message: 'No machine.' } });
  assert.equal((await ask('machines_rm', { id: 'm' }, 'at')).status, 404);
  assert.equal(asked.length, 1);
});

test('a search gets its vector here, but for words in quotes or when there is no model', async () => {
  answers['/rest/v1/rpc/sf_api_store_search'] = () => ({ body: { mode: 'hybrid', hits: [] } });
  await ask('store_search', { text: 'zebra' }, 'at');
  assert.equal(asked.pop()!.body.vector, '[0.5,1]');
  await ask('store_search', { text: '"zebra"', vector: '[9]' }, 'at');
  assert.equal(asked.pop()!.body.vector, undefined, "a caller's own is not taken");
  const words = await ask('store_search', { text: 'zebra' }, 'at', { embed: async () => { throw new Error('no model'); } });
  assert.deepEqual(words.body, { mode: 'hybrid', hits: [], note: 'not searched by meaning (no model)' }, 'and it says so');
  assert.equal(asked.pop()!.body.vector, undefined);
});

test('a long-lived token reads sessions as its owner, and does nothing else', async () => {
  const token = `sft_${'x'.repeat(43)}`;
  answers['/rest/v1/sf_tokens'] = (a) => ({ body: a.path.includes(createHash('sha256').update(token).digest('hex')) ? [{ id: 't', owner_id: 'u1', access_token: 'its-own', expires_at: '2099-01-01T00:00:00Z', last_used_at: new Date().toISOString() }] : [] });
  answers['/rest/v1/rpc/'] = () => ({ body: { sessions: [] } });
  assert.equal((await ask('ls', { fields: ['meta', 'chunks'] }, token)).status, 200);
  assert.equal(asked.at(-1)!.authz, 'Bearer its-own');
  assert.deepEqual(asked.at(-1)!.body.fields, ['meta']);
  // What the operations it has today do not show it either: keys, others' machines, the trash, the steps in between.
  await ask('machines', { whose: 'all', fields: ['name', 'accounts', 'device_key'] }, token);
  assert.deepEqual(asked.at(-1)!.body, { whose: 'mine', fields: ['name'] });
  await ask('machines', {}, token);
  assert.ok(!asked.at(-1)!.body.fields.includes('accounts'));
  for (const q of [{ deleted: true }, { needs: true }]) assert.equal((await ask('ls', q, token)).body.code, 'denied');
  assert.equal((await ask('store_read', { id: 's', what: 'steps' }, token)).body.code, 'denied');
  assert.equal((await ask('store_read', { id: 's', what: 'messages' }, token)).status, 200);
  asked = [];
  const may = ['ls', 'machines', 'store_read', 'store_search', 'login_start', 'login_finish', 'login_renew', 'files', 'files_get', 'skills', 'skills_show', 'mcp', 'save', 'telemetry'];
  for (const op of [...REQUIRED, ...Object.values(OPTIONAL).flat()].filter((o) => !may.includes(o) && !o.startsWith('app_'))) assert.equal((await ask(op, {}, token)).status, 403, op);
  assert.ok(asked.every((a) => a.path.startsWith('/rest/v1/sf_tokens')));
  // One that may list a session and not read it gets no word of what was said there.
  const meta = `p1.${JSON.stringify({ title: 'A', lastMessage: 'said' })}`;
  answers['/rest/v1/rpc/sf_api_ls'] = () => ({ body: { sessions: [{ id: 'read', meta, progress: 'p1.{}' }, { id: 'listed', meta, progress: 'p1.{}' }] } });
  answers['/rest/v1/rpc/sf_api_access'] = () => ({ body: { user: { id: 'u1' }, people: {}, teams: {}, sessions: ['read'] } });
  delete answers['/rest/v1/rpc/'];
  assert.deepEqual((await ask('ls', {}, token)).body.sessions, [{ id: 'read', meta, progress: 'p1.{}' }, { id: 'listed', meta: 'p1.{"title":"A"}' }]);
  assert.equal((await ask('ls', {}, 'sft_unknown')).body.code, 'signed_out');
});

test('live gives the topics by name, and the sign-in it was asked with as the ticket', async () => {
  const jwt = ['{"alg":"none"}', '{"sub":"u1","exp":2000000000}', ''].map((x) => Buffer.from(x).toString('base64url')).join('.');
  answers['/rest/v1/rpc/sf_api_ls'] = () => ({ status: 401, body: { code: 'PGRST303', message: 'JWT expired' } });
  assert.equal((await ask('live', { replies: true }, jwt)).status, 401);
  answers['/rest/v1/rpc/sf_api_ls'] = () => ({ body: { sessions: [] } });
  assert.deepEqual((await ask('live', { machine: 'm1', replies: true, screen: 's1' }, jwt)).body, {
    url: 'ws://sb.test/realtime/v1/websocket?apikey=public&vsn=1.0.0', ticket: jwt, expires: '2033-05-18T03:33:20.000Z',
    topics: { machine: 'realtime:sf:m1', replies: 'realtime:sf-replies:u1', screen: 'realtime:sf-screen:u1:s1' },
  });
  answers['/rest/v1/rpc/app_topics'] = (a) => (assert.equal(a.authz, `Bearer ${jwt}`), { body: ['app:u1', 'app-team:t1', 'app-team:t2'] });
  assert.deepEqual((await ask('live', { moved: true }, jwt)).body.topics, { moved: 'realtime:app:u1', 'moved:t1': 'realtime:app-team:t1', 'moved:t2': 'realtime:app-team:t2' });
});

test('the calls a minute that a project allows count here too', async () => {
  answers['/rest/v1/rpc/sf_count_call'] = () => ({ body: 3 });
  answers['/rest/v1/rpc/sf_api_ls'] = () => ({ body: {} });
  const busy = await ask('ls', {}, 'at', { perMinute: 2 });
  assert.deepEqual([busy.status, busy.body.code], [429, 'busy']);
  assert.ok(Number(busy.headers.get('retry-after')) > 0);
  assert.equal((await ask('ls', {}, 'at', { perMinute: 3 })).status, 200);
});
