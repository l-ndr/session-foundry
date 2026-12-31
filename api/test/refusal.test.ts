import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusalOf } from '../groups.js';

test('an answer that is no success: the contract\'s code, or else the status alone', () => {
  assert.deepEqual(refusalOf(403, { code: 'denied', message: 'Ask your team.', details: null, hint: null }), { code: 'denied', message: 'Ask your team.' });
  // What PostgREST says by itself of an expired token, one it can't read, and none.
  for (const code of ['PGRST303', 'PGRST301', '42501']) assert.deepEqual(refusalOf(401, { code, message: 'JWT expired' }), { code: 'signed_out' });
  assert.deepEqual([403, 404, 409, 413, 429, 503].map((s) => refusalOf(s, { code: 'constructor', message: 'x' })?.code), ['denied', 'not_found', 'conflict', 'too_large', 'busy', 'busy']);
  for (const s of [400, 418, 500, 502]) assert.equal(refusalOf(s, '<html>'), undefined, 'no answer');
  assert.equal(refusalOf(500, null), undefined);
});
