import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Pairing with nothing faked: what sf makes of a code (cli/), what the page makes
// of it (web/lib/wire.ts) and the SQL that takes both (setup/supabase/schema.sql),
// in sf local's database. Every other test checks one of the three against a
// stand-in for the next, so a value in a form that the next one refuses fails only here.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-let-in-'));
Object.assign(process.env, { SF_STATE_DIR: path.join(tmp, 'state'), SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' });
delete process.env.SF_SUPABASE_URL;
delete process.env.SF_SUPABASE_ANON_KEY;

const { letInBy, createBrowserPairing, openBrowserCommand } = await import('../../cli/src/remote/browser.js');
const { ensureDeviceKey, newDeviceKey, trustedMachines } = await import('../../cli/src/remote/device.js');
const { SeenIds } = await import('../../cli/src/remote/protocol.js');
const { connect } = await import('../../cli/src/sync/connect.js');
const { setSecret } = await import('../../cli/src/sync/credstore.js');
const { newContentKey, openFromPairing, pairingSecrets } = await import('../../cli/src/sync/crypto.js');
const { createPairing } = await import('../../cli/src/sync/signin.js');
const { sfStateDir } = await import('../../cli/src/util.js');
const { openDb } = await import('../src/db.js');
const { project } = await import('../src/local.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
// The web app's own file: it is never built with sf.
const wire = await import(pathToFileURL(path.join(root, 'web', 'lib', 'wire.ts')).href);

mkdirSync(sfStateDir(), { recursive: true });
const db = await openDb(path.join(root, 'package.json'));
const local = await project(db, path.join(tmp, 'files'));
after(async () => {
  await local.close();
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const key = newContentKey();
setSecret('content-key', key.toString('base64'));
const conn = connect()!;
const MACHINE = conn.cfg.machineId;
const target = { machine: MACHINE, session: 's', agent: 'claude', account: 'default', nativeId: '9f9f9f9f-0000-4000-8000-000000000000' };

/** The code with its last character changed. */
const near = (code: string) => code.slice(0, -1) + (code.endsWith('0') ? '1' : '0');

/** What the page does with a code (letIn in web/lib/live.ts), signed in as the same person. */
async function claim(code: string, name = 'Safari on Mac') {
  const s = await wire.codeSecrets(wire.cleanCode(code));
  const rows = await conn.sb.rpc<{ id: string; wrapped_key: string }[]>('app_browser_claim', { p_id: s.id, p_auth: s.auth, p_name: name });
  return rows.length ? { id: rows[0].id, key: await wire.unwrapKey(s.wrap, rows[0].wrapped_key, rows[0].id) } : undefined;
}

/** A message from that browser, in the database. */
async function send(me: { id: string; key: CryptoKey }, text: string) {
  const row = await wire.sealCommand(me, target, { kind: 'send', text, by: 'user' });
  await conn.sb.insert('sf_commands', row);
  return row.id as string;
}

/** Whether the database still has the browser's row, and has it as removed. */
const removed = async (id: string) =>
  (await db.query('select removed_at is not null as removed from public.sf_browsers where id = $1', [id])).rows[0]?.removed;

test('a browser is let in with what sf and the page each make of a code, and the machine takes what it sends', async () => {
  const { code } = await createBrowserPairing(conn);
  // A code with one character wrong, and the right row with a wrong proof: nothing comes back, and nothing is used up.
  const right = await wire.codeSecrets(wire.cleanCode(code));
  const wrong = await wire.codeSecrets(wire.cleanCode(near(code)));
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(await conn.sb.rpc('app_browser_claim', { p_id: wrong.id, p_auth: wrong.auth, p_name: 'x' }), []);
    assert.deepEqual(await conn.sb.rpc('app_browser_claim', { p_id: right.id, p_auth: wrong.auth, p_name: 'x' }), []);
  }
  const me = (await claim(code))!;
  assert.equal(me.key.extractable, false);
  assert.equal(await claim(code), undefined, 'a code works once');

  // The machine finds the browser, with the signature that it left for it, and opens what the browser sent.
  const trusted = await trustedMachines(conn.sb.api, conn.keys);
  assert.deepEqual(await letInBy(conn.sb, trusted, me.id), { name: 'Safari on Mac' });
  const [row] = await conn.sb.select('sf_commands', `select=*&id=eq.${await send(me, 'hello')}`);
  assert.equal((openBrowserCommand(conn.keys, MACHINE, row, new SeenIds()).command as { text?: string }).text, 'hello');
});

test('a removed browser is gone for the page, the machine and the database, and nothing brings it back', async () => {
  const me = (await claim((await createBrowserPairing(conn)).code))!;
  const trusted = await trustedMachines(conn.sb.api, conn.keys);
  await conn.sb.rpc('app_browser_remove', { p_id: me.id });
  assert.deepEqual(await conn.sb.select('sf_browsers', `select=id&id=eq.${me.id}`), [], 'the page reads no row, and drops its key');
  await assert.rejects(letInBy(conn.sb, trusted, me.id), /that browser was removed/);
  await assert.rejects(send(me, 'again'), /row-level security/);
  // The sign-in alone can neither delete the row nor take the mark off it, and is told so.
  await assert.rejects(conn.sb.remove('sf_browsers', `id=eq.${me.id}`), /permission denied/);
  await assert.rejects(conn.sb.update('sf_browsers', `id=eq.${me.id}`, { removed_at: null }), /permission denied/);
  assert.equal(await removed(me.id), true);
  await assert.rejects(send(me, 'again'), /row-level security/);
});

test('a browser goes when the machine that let it in gets another device key', async () => {
  const me = (await claim((await createBrowserPairing(conn)).code, 'Chrome on Linux'))!;
  assert.deepEqual(await letInBy(conn.sb, await trustedMachines(conn.sb.api, conn.keys), me.id), { name: 'Chrome on Linux' });
  // sf logout and sf login there.
  newDeviceKey();
  await ensureDeviceKey(conn.sb.api, conn.keys, conn.cfg);
  assert.equal(await removed(me.id), true);
  await assert.rejects(letInBy(conn.sb, await trustedMachines(conn.sb.api, conn.keys), me.id), /that browser was removed/);
  // The machine lets a browser in again, under its new key.
  const next = (await claim((await createBrowserPairing(conn)).code))!;
  assert.notEqual(next.id, me.id);
  assert.deepEqual(await letInBy(conn.sb, await trustedMachines(conn.sb.api, conn.keys), next.id), { name: 'Safari on Mac' });
});

test('a machine\'s code, as sf makes it, is spent once and opens the content key', async () => {
  const { code } = await createPairing(conn);
  // The sf-pair function's call, which only the service role may make.
  const spend = async (s: { id: string; auth: string }) =>
    (await db.query('select * from public.sf_pair_claim($1, $2)', [s.id, s.auth])).rows;
  const s = pairingSecrets(code);
  assert.deepEqual(await spend(pairingSecrets(near(code))), []);
  assert.deepEqual(await spend({ id: s.id, auth: pairingSecrets(near(code)).auth }), []);
  const [row] = await spend(s);
  assert.equal(row.machine_id, MACHINE);
  assert.deepEqual(openFromPairing(row.wrapped_key, s.wrap), key);
  assert.deepEqual(await spend(s), []);
});
