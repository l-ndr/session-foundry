// The export, from a provider that answers a part at a time and is busy now and then.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brotliCompressSync } from 'node:zlib';
import { exportLines } from '../lib/export.ts';
import { SfError } from '../lib/provider.ts';

const person = { id: 'owner', email: 'owner@example.test' };
const real = globalThis.fetch;

function download(failure?: 'teams' | 'manifest' | 'name', without: string[] = []) {
  let busy = true;
  const ask = async (op: string, q: any) => {
    if (without.includes(op)) throw new SfError('Your provider does not have this.', 501, 'unsupported');
    switch (op) {
      case 'machines': return assert.equal(q.whose, 'mine'), { machines: [{ id: 'm1', name: 'laptop', accounts: 'never asked for' }] };
      case 'trust': return { browsers: [{ id: 'b1', name: 'Safari', sig: 'secret' }], tokens: [{ id: 't1', name: 'ci', app: null }] };
      case 'skills': return { skills: q.deleted ? [{ name: 'old', version: 2 }] : [] };
      case 'skills_show': return { skill: { name: q.name, version: q.version, body: `text ${q.version}` }, versions: q.version === 2 ? [{ version: 1 }] : [] };
      case 'team':
        if (failure === 'teams') throw new SfError('team lookup failed', 400, 'invalid');
        return { teams: [{ team: 'sample' }] };
      case 'ls': {
        assert.equal(q.whose, 'mine', "a teammate's session is not this person's");
        if (q.deleted) return { sessions: [] };
        const chunks = failure === 'manifest' ? 'p1.{}' : failure === 'name' ? 'p1.["a","../b"]' : 'p1.["part"]';
        return q.next ? { sessions: [{ id: 'two' }] } : { sessions: [{ id: 'one', chunks }], next: 'more' };
      }
      case 'store_read':
        if (busy) {
          busy = false;
          throw new SfError('busy', 429, 'busy');
        }
        return { rows: q.what === 'messages' ? [{ seq: 0, body: `p1."${q.id}"` }] : [] };
      case 'files': return { files: [{ session_id: 'one', owner_id: 'owner', path: 'a.md', name: 'f1' }, { session_id: 'x', owner_id: 'someone', path: 'b.md', name: 'f2' }] };
      case 'files_get': return { links: [{ name: q.names[0], url: `https://files.test/${q.names[0]}` }] };
    }
    throw new Error(op);
  };
  async function* more(): AsyncGenerator<[string, object]> {
    yield ['plan', { name: 'free' }];
  }
  globalThis.fetch = async (url, init) => {
    assert.equal(new Headers(init?.headers).has('authorization'), false, 'a link is enough by itself');
    return String(url).endsWith('/part') ? new Response(null, { status: 404 }) : new Response(Buffer.concat([Buffer.from('c0.'), brotliCompressSync('# A')]));
  };
  return exportLines(person, ask, true, more());
}
test.after(() => void (globalThis.fetch = real));

test('everything of the person comes, and nothing that is a key or a teammate\'s', async () => {
  const text = (await Array.fromAsync(download())).join('');
  const rows = text.trim().split('\n').map((s) => JSON.parse(s));
  assert.deepEqual(rows.map((r) => r.type), ['account', 'plan', 'machine', 'browser', 'token', 'skill', 'skill_version', 'team', 'session', 'session', 'message', 'message', 'document', 'transcript', 'end']);
  assert.doesNotMatch(text, /secret|never asked for|b\.md/);
  assert.deepEqual(rows.filter((r) => r.type === 'message').map((r) => r.body), ['one', 'two']);
  assert.equal(rows.find((r) => r.type === 'skill').body, 'text 2', 'a removed skill too');
  assert.equal(rows.find((r) => r.type === 'document').text, '# A');
  assert.equal(rows.find((r) => r.type === 'transcript').error, 'not in the cloud');
});

test('a provider without teams, skills or tokens still gives the rest', async () => {
  const types = (await Array.fromAsync(download(undefined, ['team', 'skills', 'trust', 'files']))).join('').trim().split('\n').map((s) => JSON.parse(s).type);
  assert.deepEqual([types.includes('session'), types.includes('team'), types.at(-1)], [true, false, 'end']);
});

test('incomplete exports never get an end marker', async () => {
  await assert.rejects(Array.fromAsync(download('teams')), /team lookup failed/);
  await assert.rejects(Array.fromAsync(download('manifest')), /Invalid transcript list/);
  await assert.rejects(Array.fromAsync(download('name')), /Invalid transcript list/);
});
