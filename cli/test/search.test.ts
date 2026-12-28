import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.SF_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), 'sf-search-'));
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = mkdtempSync(path.join(os.tmpdir(), 'sf-search-home-'));

const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { cloudSearch, MAX_QUERY } = await import('../src/sync/search.js');

setSecret('refresh-token', 'rt');

/** A Supabase stand-in for the two search endpoints; `embed` false answers as a project without the function. */
function project(opts: { embed: boolean }) {
  const calls: { path: string; body: any }[] = [];
  const impl = (async (input: any, init: any) => {
    const url = new URL(String(input));
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ path: url.pathname, body });
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
    if (url.pathname === '/auth/v1/token') return ok({ access_token: 'at', refresh_token: 'rt2', expires_in: 3600, user: { id: 'user-1' } });
    if (url.pathname === '/functions/v1/sf-embed') {
      if (!opts.embed) return new Response(JSON.stringify({ message: 'Function not found' }), { status: 404 });
      return ok({ embedding: Array.from({ length: 384 }, (_, i) => i / 384) });
    }
    if (url.pathname === '/rest/v1/rpc/sf_hybrid_search') {
      return ok([{ session_id: 's1', seq: 3, score: 0.03, keyword_rank: 1, semantic_rank: 2, role: 'assistant', snippet: 'fixed the **login**\n bug' }]);
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { sb: new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl), calls };
}

test('search sends the query and its vector, and returns ranked sessions with the best match', async () => {
  const p = project({ embed: true });
  const r = await cloudSearch(p.sb, 'login bug');
  assert.equal(r.mode, 'hybrid');
  assert.deepEqual(r.hits, [{ session: 's1', seq: 3, score: 0.03, keywordRank: 1, semanticRank: 2, role: 'assistant', snippet: 'fixed the **login** bug' }]);
  assert.match(p.calls.find((c) => c.path.endsWith('sf_hybrid_search'))!.body.query_embedding, /^\[0,0\.0026/);
});

test('without the sf-embed function, search falls back to keywords and says why', async () => {
  const p = project({ embed: false });
  const r = await cloudSearch(p.sb, 'login', 5);
  assert.equal(r.mode, 'keyword');
  assert.match(r.vectorNote!, /run sf-setup/);
  assert.deepEqual(p.calls.find((c) => c.path.endsWith('sf_hybrid_search'))!.body, { query_text: 'login', query_embedding: null, match_count: 5 });
});

test('a phrase in quotes is looked for exactly, without vectors', async () => {
  const p = project({ embed: true });
  const r = await cloudSearch(p.sb, '"login bug" -staging');
  assert.deepEqual([r.mode, r.vectorNote], ['keyword', undefined]);
  assert.ok(!p.calls.some((c) => c.path.startsWith('/functions/')));
});

test('a long message cut through an emoji keeps no half of it, which the database would refuse', async () => {
  const { truncateMiddle } = await import('../src/util.js');
  const text = 'a'.repeat(29) + '😀' + 'b'.repeat(100) + '😀' + 'c'.repeat(29);
  const cut = truncateMiddle(text, 100);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), 'no unpaired surrogate');
  assert.ok(!JSON.stringify(cut).includes('\\ud'));
});

test('a query longer than the database reads is refused, with the limit, before anything is sent', async () => {
  const p = project({ embed: true });
  await assert.rejects(cloudSearch(p.sb, 'x'.repeat(MAX_QUERY + 1)), /too long to search for: 1000 characters at most/);
  assert.equal(p.calls.length, 0);
  assert.equal((await cloudSearch(p.sb, 'x'.repeat(MAX_QUERY))).hits.length, 1);
});
