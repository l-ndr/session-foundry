import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { Api } from '../src/sync/api.js';

process.env.SF_STATE_DIR = mkdtempSync(path.join(os.tmpdir(), 'sf-search-'));
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = mkdtempSync(path.join(os.tmpdir(), 'sf-search-home-'));

const { cloudSearch, MAX_QUERY } = await import('../src/sync/search.js');

/** A provider that finds one session, and says what it was asked. */
function project(note?: string) {
  const calls: any[] = [];
  const api = { call: async (op: string, q: object) => (calls.push([op, q]), { mode: note ? 'keyword' : 'hybrid', note, hits: [{ session_id: 's1', seq: 3, score: 0.03, keyword_rank: 1, semantic_rank: 2, role: 'assistant', snippet: 'fixed the **login**\n bug' }] }) };
  return { api: api as unknown as Api, calls };
}

test('search sends the query, and returns ranked sessions with the best match', async () => {
  const p = project();
  const r = await cloudSearch(p.api, 'login bug', 500, { agent: 'claude' });
  assert.deepEqual(r, { mode: 'hybrid', hits: [{ session: 's1', seq: 3, score: 0.03, keywordRank: 1, semanticRank: 2, role: 'assistant', snippet: 'fixed the **login** bug' }] });
  assert.deepEqual(p.calls, [['store_search', { text: 'login bug', limit: 100, agent: 'claude' }]]);
});

test('a search by words alone says why, when the provider does', async () => {
  const r = await cloudSearch(project('not searched by meaning (no model)').api, 'login', 5);
  assert.deepEqual([r.mode, r.vectorNote], ['keyword', 'not searched by meaning (no model)']);
});

test('a long message cut through an emoji keeps no half of it, which the database would refuse', async () => {
  const { truncateMiddle } = await import('../src/util.js');
  const text = 'a'.repeat(29) + '😀' + 'b'.repeat(100) + '😀' + 'c'.repeat(29);
  const cut = truncateMiddle(text, 100);
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(cut), 'no unpaired surrogate');
  assert.ok(!JSON.stringify(cut).includes('\\ud'));
});

test('a query longer than the database reads is refused, with the limit, before anything is sent', async () => {
  const p = project();
  await assert.rejects(cloudSearch(p.api, 'x'.repeat(MAX_QUERY + 1)), /too long to search for: 1000 characters at most/);
  assert.equal(p.calls.length, 0);
  assert.equal((await cloudSearch(p.api, 'x'.repeat(MAX_QUERY))).hits.length, 1);
});
