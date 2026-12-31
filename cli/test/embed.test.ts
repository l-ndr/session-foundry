import assert from 'node:assert/strict';
import { test } from 'node:test';

// The sf-embed Edge Function itself, with stand-ins for what Supabase's runtime gives it:
// its variables, its model, and the requests it makes of the project.

const vars: Record<string, string> = { SUPABASE_URL: 'http://sb.test', SUPABASE_ANON_KEY: 'anon', SUPABASE_SERVICE_ROLE_KEY: 'service', SF_CALLS_PER_MINUTE: '2' };
const served: ((req: Request) => Promise<Response>)[] = [];
const seen = { runs: 0, counted: [] as (string | null)[], count: 0, countingWorks: true, waiting: 0, asked: 0, slow: 0 };
Object.assign(globalThis, {
  Deno: { env: { get: (k: string) => vars[k] }, serve: (h: (req: Request) => Promise<Response>) => served.push(h) },
  Supabase: { ai: { Session: class { async run() { seen.runs++; await new Promise((ok) => setTimeout(ok, seen.slow)); return new Float32Array(384); } } } },
});
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = new URL(String(input));
  const headers = new Headers(init.headers);
  if (url.pathname === '/auth/v1/user') return Response.json({ id: 'user-1' }, { status: headers.get('authorization') === 'Bearer good' && headers.get('apikey') === 'anon' ? 200 : 401 });
  if (url.pathname === '/rest/v1/rpc/sf_count_call') {
    seen.counted.push(headers.get('authorization'));
    return seen.countingWorks ? Response.json(++seen.count) : Response.json({ message: 'no such function' }, { status: 404 });
  }
  // The database's own job: nothing waits, or one message does.
  if (url.pathname === '/rest/v1/rpc/sf_auto_unembedded') {
    seen.asked++;
    return Response.json(Array.from({ length: seen.waiting }, (_, i) => ({ session_id: 's', seq: i, text: 'hello', part: 0, revision: 'r' })));
  }
  if (url.pathname === '/rest/v1/rpc/sf_auto_set_embeddings') return Response.json(JSON.parse(init.body).items.length);
  return Response.json({}, { status: 404 });
}) as typeof fetch;

// The function reads its variables once, as it starts: one copy with the limit, one without.
// @ts-ignore: the query only makes it a second copy, as a new worker is.
const start = async (copy: string) => void (await import(`../../providers/supabase/functions/sf-embed/index.js?${copy}`));
await start('limited');
delete vars.SF_CALLS_PER_MINUTE;
await start('unlimited');
const [limited, unlimited] = served;
const ask = (serve: typeof limited, body: unknown, headers: Record<string, string> = { authorization: 'Bearer good' }) =>
  serve(new Request('http://fn.test/sf-embed', { method: 'POST', headers, body: JSON.stringify(body) }));

test('a search\'s vector counts as one of the person\'s calls where the project limits them', async () => {
  const stranger = await ask(limited, { query: 'login bug' }, { authorization: 'Bearer wrong' });
  assert.deepEqual([stranger.status, seen.counted.length, seen.runs], [401, 0, 0], 'no sign-in: no work, and nothing counted');

  for (const n of [1, 2]) {
    const res = await ask(limited, { query: 'login bug' });
    assert.deepEqual([res.status, (await res.json()).embedding.length, seen.runs], [200, 384, n]);
  }
  assert.deepEqual(seen.counted, ['Bearer good', 'Bearer good'], 'counted as the caller, by the database');

  const over = await ask(limited, { query: 'login bug' });
  assert.equal(over.status, 429);
  assert.match((await over.json()).error, /^Too many calls: 2 a minute is the most here\. Try again in \d+ seconds\.$/);
  assert.match(over.headers.get('retry-after') ?? '', /^\d+$/);
  assert.equal(seen.runs, 2, 'the model did not run');

  // A limit must not take search down: if the count can't be had, the call goes on.
  seen.countingWorks = false;
  assert.equal((await ask(limited, { query: 'login bug' })).status, 200);
  seen.countingWorks = true;
});

test('the database\'s own job is nobody\'s call, and without a limit nothing is counted', async () => {
  const before = seen.counted.length;
  seen.waiting = 1;
  const job = await ask(limited, { auto: 0, of: 1 }, { 'x-sf-embed-secret': 'secret' });
  assert.deepEqual([job.status, await job.json()], [200, { embedded: 1 }]);
  for (let i = 0; i < 5; i++) assert.equal((await ask(unlimited, { query: 'login bug' })).status, 200);
  assert.equal(seen.counted.length, before);
  assert.equal((await ask(unlimited, { query: ' ' })).status, 400);
});

test('the calls one worker gets at once share its time: they take turns, and those that find it spent ask for nothing', async () => {
  Object.assign(seen, { waiting: 3, asked: 0, slow: 400 });
  const jobs = await Promise.all([0, 1, 2].map((auto) => ask(unlimited, { auto, of: 3 }, { 'x-sf-embed-secret': 'secret' })));
  assert.deepEqual(await Promise.all(jobs.map((r) => r.json())), [{ embedded: 2 }, { embedded: 0 }, { embedded: 0 }]);
  assert.equal(seen.asked, 1);
});
