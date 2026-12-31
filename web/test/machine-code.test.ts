// The code for a new machine. cli/test/pair.test.ts checks that sf makes the same of it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codeRow, newCode } from '../lib/machine-code.ts';

test('the provider gets a name and a hash that every character of the code counts for', async () => {
  const code = newCode();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){2}[0-9A-HJKMNP-TV-Z]{4}$/);
  const row = await codeRow(code);
  assert.match(row.id, /^[0-9a-f]{32}$/);
  assert.match(row.auth_hash, /^[0-9a-f]{64}$/);
  const near = await codeRow(code.slice(0, -1) + (code.endsWith('A') ? 'B' : 'A'));
  assert.ok(near.id !== row.id && near.auth_hash !== row.auth_hash);
});
