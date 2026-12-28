// Exercise the export with the real query builder and a local stand-in for PostgREST.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { exportLines } from '../lib/export.ts';

const person = { id: 'owner', email: 'owner@example.test' };

function download(failure?: 'teams' | 'manifest' | 'name') {
  const db = createClient('https://example.test', 'test', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const q = url.searchParams;
        const from = Number(q.get('offset') ?? 0);
        switch (url.pathname.split('/').at(-1)) {
          case 'sf_tokens':
            assert.equal(q.has('owner_id'), false);
            assert.equal(q.get('select'), 'name,created_at,last_used_at,scope');
            assert.equal(q.get('order'), 'created_at.asc,id.asc');
            assert.equal(new Headers(init?.headers).get('prefer')?.includes('count=exact') ?? false, from === 0);
            assert.ok(from < 2);
            return Response.json([{ name: 'test' + from }], { headers: { 'Content-Range': `${from}-${from}/2` } });
          case 'sf_permission_ls':
            if (failure === 'teams') return Response.json({ message: 'team lookup failed' }, { status: 400 });
            return Response.json({ teams: [{ team: 'sample' }] });
          default:
            assert.equal(q.get('owner_id'), 'eq.owner');
            if (url.pathname.endsWith('/sf_sessions')) {
              const chunks = failure === 'manifest' ? 'p1.{}' : failure === 'name' ? 'p1.["a","../b"]' : null;
              return Response.json(from ? [] : [{ id: 'one', chunks }]);
            }
            return Response.json([]);
        }
      },
    },
  });
  return exportLines(person, db, true, []);
}

test('export reads only public token metadata and keeps team sessions out', async () => {
  const rows = (await Array.fromAsync(download())).map((s) => JSON.parse(s));
  assert.deepEqual(rows.map((r) => r.type), ['account', 'token', 'token', 'team', 'session', 'end']);
  assert.deepEqual(rows.filter((r) => r.type === 'token').map((r) => r.name), ['test0', 'test1']);
});

test('incomplete exports never get an end marker', async () => {
  await assert.rejects(Array.fromAsync(download('teams')), /team lookup failed/);
  await assert.rejects(Array.fromAsync(download('manifest')), /Invalid transcript list/);
  await assert.rejects(Array.fromAsync(download('name')), /Invalid transcript list/);
});
