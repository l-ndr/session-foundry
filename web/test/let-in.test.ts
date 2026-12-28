// Letting this browser in: what the page makes of the code from sf machines add --browser (lib/wire.ts),
// held to the construction itself. cli/test/browser.test.ts runs the same code against the machine's side.

import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, hkdfSync, pbkdf2Sync, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { cleanCode, codeSecrets, unwrapKey } from '../lib/wire.ts';

/** A code's three values as the machine makes them (browserPairingSecrets in cli/src/sync/crypto.ts). */
function onTheMachine(code: string) {
  const slow = pbkdf2Sync(code, 'sf-pair-browser-v2', 600_000, 32, 'sha256');
  const out = Buffer.from(hkdfSync('sha256', slow, Buffer.alloc(0), 'sf-pair-parts', 80));
  return { id: out.subarray(0, 16).toString('hex'), auth: out.subarray(16, 48).toString('hex'), wrap: out.subarray(48) };
}

test('a code is read however it was typed, and nothing else is', () => {
  assert.equal(cleanCode(' abcd-efgh jkmn\n'), 'ABCDEFGHJKMN');
  assert.equal(cleanCode('oIl0-0000-0000'), '011000000000');
  for (const no of ['', 'ABCD-EFGH-JKM', 'ABCD-EFGH-JKMNP', 'ABCD-EFGH-JKMU']) assert.equal(cleanCode(no), undefined, no);
});

test('the page sends no character of the code: the name of its row, the proof and the key each come from all of it', async () => {
  const code = cleanCode('ABCD-EFGH-JKMN')!;
  const mine = await codeSecrets(code);
  const theirs = onTheMachine(code);
  assert.match(mine.id, /^[0-9a-f]{32}$/);
  assert.match(mine.auth, /^[0-9a-f]{64}$/);
  assert.deepEqual([mine.id, mine.auth], [theirs.id, theirs.auth]);

  // What the machine leaves for the code: this browser's key, locked with the third value and bound to the browser's id.
  const browser = '0b0b0b0b-0000-4000-8000-000000000001';
  const key = randomBytes(32);
  const lock = (aad: string) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', theirs.wrap, iv).setAAD(Buffer.from(aad));
    return Buffer.concat([iv, c.update(key), c.final(), c.getAuthTag()]).toString('base64');
  };
  const left = lock(`sf-browser-key:${browser}`);
  const got = await unwrapKey(mine.wrap, left, browser);
  assert.equal(got.extractable, false, 'a script on the page can use it, not carry it away');
  // It is that key: what the page encrypts with it, the machine reads.
  const iv = randomBytes(12);
  const sealed = Buffer.from(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, got, new TextEncoder().encode('hello')));
  const d = createDecipheriv('aes-256-gcm', key, iv).setAuthTag(sealed.subarray(-16));
  assert.equal(Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]).toString(), 'hello');
  await assert.rejects(unwrapKey(mine.wrap, lock('sf-browser-key:0b0b0b0b-0000-4000-8000-000000000002'), browser), 'not a key left for another browser');

  // One character off, wherever it is: another row, another proof, and the key stays shut.
  for (let i = 0; i < code.length; i++) {
    const near = await codeSecrets(code.slice(0, i) + (code[i] === 'Z' ? 'Y' : 'Z') + code.slice(i + 1));
    assert.notEqual(near.id, mine.id, `character ${i + 1} is in the row's name`);
    assert.notEqual(near.auth, mine.auth, `character ${i + 1} is in the proof`);
    await assert.rejects(unwrapKey(near.wrap, left, browser), `character ${i + 1} is in the key`);
  }
});
