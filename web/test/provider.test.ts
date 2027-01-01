// The app and the provider: where the token goes and where it never goes, whose requests are taken, how a sign-in
// is kept and renewed, and what a page makes of a record.

import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

process.env.SF_PROVIDER = 'https://provider.test/at/';
const { behind, call, SfError } = await import('../lib/provider.ts');
const { foreign, fromHere } = await import('../lib/origin.ts');
const { relay } = await import('../lib/relay.ts');
const { ACCESS, accessIn, forget, keep, newChallenge, RENEW, renewed } = await import('../lib/session.ts');
const { summary } = await import('../lib/summary.ts');
const { checkSkill } = await import('../lib/skill.ts');

const OPS = ['ls', 'login_renew', 'live', 'app_now', 'app_session', 'app_activity', 'app_projects'];
const found = { api: 1, provider: 'made up', package: 'session-foundry-provider-made-up', base: 'https://provider.test/v1/', operations: OPS, routes: [{ base: 'https://provider.test/fast/', headers: { apikey: 'public' }, operations: ['ls'] }] };
let asked: { url: string; headers: Headers; body: any; redirect?: string }[] = [];
let says: (op: string, body: any) => Response | Promise<Response> = () => Response.json({});
let about: object = found;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (url === 'https://provider.test/at/.well-known/session-foundry.json') return Response.json(about);
  const body = JSON.parse(String(init?.body));
  asked.push({ url, headers: new Headers(init?.headers), body, redirect: init?.redirect });
  return says(url.split('/').pop()!, body);
};
beforeEach(() => {
  asked = [];
  says = () => Response.json({});
});

test('a call goes the shortest way with the token, follows no redirect, and one without a token goes to the base', async () => {
  await call('ls', {}, 'tok');
  await call('login_renew', { renew_token: 'r' });
  assert.deepEqual(asked.map((a) => [a.url, a.headers.get('authorization'), a.headers.get('apikey'), a.redirect]),
    [['https://provider.test/fast/ls', 'Bearer tok', 'public', 'error'], ['https://provider.test/v1/login_renew', null, null, 'error']]);
});

test('a refusal comes in the provider\'s words, and what stands in front of it is not quoted', async () => {
  const why = async (res: Response) => {
    says = () => res;
    return call('ls', {}, 'tok').then(() => assert.fail(), (err) => [err.status, err.code, err.message]);
  };
  assert.deepEqual(await why(Response.json({ code: 'denied', message: 'Not yours.' }, { status: 403 })), [403, 'denied', 'Not yours.']);
  assert.deepEqual(await why(Response.json({ code: 'PGRST303', message: 'JWT expired' }, { status: 401 })), [401, 'signed_out', 'This sign-in has ended. Sign in again.']);
  assert.match((await why(new Response('<html>', { status: 502 })))[2], /can't be reached/);
  await assert.rejects(call('team', {}, 'tok'), (err: any) => err instanceof SfError && err.code === 'unsupported');
});

test('a page of another site can have nothing done here', async () => {
  const post = (headers: Record<string, string>, method = 'POST') => new Request('http://127.0.0.1:3000/ask/ls', { method, headers: { host: '127.0.0.1:3000', ...headers }, ...(method === 'POST' && { body: '{"ids":["a"]}' }) });
  for (const origin of ['https://evil.test', 'http://127.0.0.1:4350', 'null']) {
    const no = await relay(post({ origin }), 'ls', 'tok');
    assert.equal(no.status, 403, origin);
    assert.equal(foreign(post({ origin })), true, `${origin}, for every form and route`);
  }
  assert.equal((await relay(post({}), 'ls', 'tok')).status, 403, 'nor one that does not say');
  assert.equal(asked.length, 0, 'and nothing of it reached the provider');
  assert.equal(foreign(post({ cookie: `a=b; ${ACCESS}=x` })), true);
  assert.equal(foreign(post({})), false, 'a program with no sign-in, such as another service that reports something');
  assert.equal(foreign(post({ origin: 'https://evil.test' }, 'GET')), false);

  const here = { origin: 'http://127.0.0.1:3000' };
  assert.equal(fromHere(post(here).headers), true);
  assert.equal((await relay(post(here), 'ls', undefined)).status, 401);
  assert.equal((await relay(post(here), 'rm', 'tok')).status, 501, 'only what an open page needs');
  const yes = await relay(post(here), 'ls', 'tok');
  assert.deepEqual([yes.status, yes.headers.get('cache-control'), asked[0].body], [200, 'no-store', { ids: ['a'] }]);
});

/** Cookies as a request has them, with how each was last set. */
function jar(from: Record<string, string> = {}) {
  const now = new Map(Object.entries(from));
  const how: Record<string, any> = {};
  return { how, get: (n: string) => (now.has(n) ? { value: now.get(n)! } : undefined), set: (n: string, v: string, o: object) => void (now.set(n, v), (how[n] = o)) };
}
const signIn = (n: number, seconds = 3600) => ({ access_token: `a${n}`, renew_token: `r.${n}`, expires: new Date(Date.now() + seconds * 1000).toISOString() });

test('the sign-in is where no script and no other site gets at it', () => {
  const j = jar();
  keep(j, signIn(1), true);
  for (const name of [ACCESS, RENEW]) assert.deepEqual([j.how[name].httpOnly, j.how[name].secure, j.how[name].sameSite], [true, true, 'lax']);
  assert.equal(accessIn(j), 'a1');
  keep(j, signIn(2), false);
  assert.equal(j.how[ACCESS].secure, false, 'over http, which is this computer alone');
  forget(j, true);
  assert.equal(accessIn(j), undefined);
  assert.equal(j.how[RENEW].maxAge, 0);
});

test('a sign-in is renewed once for all that ask, kept when nobody answers, and forgotten when it was ended', async () => {
  const j = jar();
  assert.deepEqual(await renewed(j), { in: false });
  keep(j, signIn(1), true);
  assert.deepEqual(await renewed(j), { in: true }, 'good for a while yet');
  keep(j, signIn(2, 60), true);
  let times = 0;
  says = () => (times++, Response.json(signIn(3)));
  const all = await Promise.all([renewed(j), renewed(j), renewed(j)]);
  assert.deepEqual([times, all.map((r) => r.keep?.access_token), asked[0].body], [1, ['a3', 'a3', 'a3'], { renew_token: 'r.2' }]);

  keep(j, signIn(4, -60), true);
  says = () => new Response('', { status: 502 });
  assert.deepEqual(await renewed(j), { in: true });
  assert.equal(accessIn(j), undefined);
  says = () => Response.json({ code: 'signed_out', message: 'Ended.' }, { status: 401 });
  assert.deepEqual(await renewed(j), { in: false, forget: true }, 'asked again, since the last time gave nothing');
});

test('a renewed sign-in is shared for a minute and then gone, though no timer ever fires', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const [first, other] = [jar(), jar()];
  keep(first, signIn(5, -60), true);
  keep(other, signIn(6, -60), true);
  says = () => Response.json(signIn(7));
  await renewed(first);
  t.mock.timers.tick(59_000);
  assert.equal((await renewed(first)).keep?.access_token, 'a7', 'a request that was on its way with the old cookie');
  assert.equal(asked.length, 1);
  t.mock.timers.tick(2_000);
  await renewed(other);
  assert.deepEqual([...(globalThis as any).sfRenewing.keys()], ['r.6'], 'nobody else\'s is still here');
  says = () => Response.json({ code: 'signed_out', message: 'Used.' }, { status: 401 });
  assert.deepEqual(await renewed(first), { in: false, forget: true }, 'a cookie that was used up opens nothing');
});

test('what is sent of a secret for coming back does not give it away', () => {
  const [a, b] = [newChallenge(), newChallenge()];
  assert.notEqual(a.verifier, b.verifier);
  assert.match(a.challenge, /^[\w-]{43}$/);
  assert.notEqual(a.challenge, a.verifier);
});

test('a record becomes what a page shows: at work, waiting, and whose it is', () => {
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const names = { me: 'me', machines: new Map([['m1', { name: 'laptop', platform: 'darwin' }], ['w', { name: 'web', platform: 'web' }]]), people: { you: 'you@example.test' }, teams: { t: 'acme' } };
  const row = { id: 's1', owner_id: 'me', machine_id: 'm1', agent: 'claude', account: 'work', native_id: 'n1', meta: 'p1.{"title":"Made up","cwd":"/code/api","gitBranch":"main"}', updated_at: ago(1) };
  const is = (o: object) => summary({ ...row, ...o }, names);
  const quiet = is({});
  assert.deepEqual([quiet.title, quiet.machine, quiet.folder, quiet.branch, quiet.state, quiet.attach, 'progress' in quiet, 'owner' in quiet], ['Made up', 'laptop', '/code/api', 'main', null, 'sf attach s1', false, false]);
  const working = is({ progress_at: ago(3), progress: 'p1.{"last":"Reading"}' });
  assert.deepEqual([working.state, working.progress?.last], ['running', 'Reading']);
  assert.equal(is({ progress_at: ago(300) }).state, null);
  assert.equal(is({ state: 'idle', state_at: ago(1), progress_at: ago(3) }).state, 'idle', 'its state is newer');
  const asks = is({ progress: `p1.${JSON.stringify({ needs: 'Which one?', moved: ago(60) })}` });
  assert.deepEqual([asks.state, asks.progress?.needs], ['waiting', 'Which one?']);
  assert.equal(is({ progress: `p1.${JSON.stringify({ needs: 'Which one?', moved: ago(60 * 24 * 8) })}` }).state, null);
  const theirs = is({ owner_id: 'you', team_id: 't', project: 'api' });
  assert.deepEqual([theirs.owner, theirs.team, theirs.project, theirs.attach], ['you@example.test', 'acme', 'api', null]);
  assert.equal(is({ machine_id: 'w' }).attach, null);
  assert.equal(is({ agent: 'whatsapp' }).attach, null);
});

test('a skill says its name and when to use it', () => {
  const text = (more: string) => `---\n${more}\n---\n\n1. Go.\n`;
  assert.deepEqual(checkSkill(text('name: deploy\ndescription: >\n  When a branch\n  is ready.')), { name: 'deploy', description: 'When a branch is ready.' });
  assert.throws(() => checkSkill('1. Go.'), /frontmatter/);
  assert.throws(() => checkSkill(text('name: other\ndescription: x'), 'deploy'), /not deploy/);
  assert.throws(() => checkSkill(text('name: deploy')), /description/);
  assert.throws(() => checkSkill(text('name: sf-setup\ndescription: x')), /own skills/);
});

test('a provider without the pages is named with what updates it', async (ctx) => {
  assert.equal(await behind(), undefined);
  ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3600_000 });
  about = { ...found, operations: ['ls'] };
  assert.match((await behind())!, /Run sf setup --provider made-up/);
  ctx.mock.timers.setTime(Date.now() + 3600_000);
  about = { ...found, base: 'https://elsewhere.test/' };
  await assert.rejects(call('ls', {}, 'tok'), /another site/);
  assert.deepEqual(asked, []);
});
