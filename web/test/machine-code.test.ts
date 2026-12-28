// The code for a new machine. cli/test/pair.test.ts checks that sf makes the same of it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeRow, newCode } from '../lib/machine-code.ts';

test('the database gets a name and a hash that every character of the code counts for', async () => {
  const code = newCode();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){2}[0-9A-HJKMNP-TV-Z]{4}$/);
  const row = await codeRow(code);
  assert.match(row.p_id, /^[0-9a-f]{32}$/);
  assert.match(row.p_auth_hash, /^[0-9a-f]{64}$/);
  const near = await codeRow(code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A'));
  assert.ok(near.p_id !== row.p_id && near.p_auth_hash !== row.p_auth_hash);
});
