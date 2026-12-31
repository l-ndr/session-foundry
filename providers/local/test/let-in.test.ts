import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Pairing with nothing faked: what sf makes of a code (cli/), what the page makes
// of it (web/lib/wire.ts) and the SQL that takes both (providers/supabase/schema.sql),
// in the local provider's database, behind a stand-in for Supabase's own part (cli/test/api-functions.ts). Every other test checks one of the three against a
// stand-in for the next, so a value in a form that the next one refuses fails only here.

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-let-in-'));
Object.assign(process.env, { SF_STATE_DIR: path.join(tmp, 'state'), SF_HOME_OVERRIDE: path.join(tmp, 'home'), SF_CREDSTORE: 'file', CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' });
delete process.env.SF_PROVIDER;

const { letInBy, createBrowserPairing, openBrowserCommand } = await import('../../../cli/src/remote/browser.js');
const { ensureDeviceKey, newDeviceKey, trustedMachines } = await import('../../../cli/src/remote/device.js');
const { SeenIds } = await import('../../../cli/src/remote/protocol.js');
const { connect } = await import('../../../cli/src/sync/connect.js');
const { saveProvider } = await import('../../../cli/src/sync/provider.js');
const { setSecret } = await import('../../../cli/src/sync/credstore.js');
const { newContentKey } = await import('../../../cli/src/sync/crypto.js');
const { createPairing, pairIn } = await import('../../../cli/src/sync/signin.js');
const { sfStateDir } = await import('../../../cli/src/util.js');
const { openDb } = await import('../src/db.js');
const { functionsProvider, inPglite } = await import('../../../cli/test/api-functions.js');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
// The web app's own file: it is never built with sf.
const wire = await import(pathToFileURL(path.join(root, 'web', 'lib', 'wire.ts')).href);

mkdirSync(sfStateDir(), { recursive: true });
const db = await openDb();
const provider = await functionsProvider(inPglite(db));
after(async () => {
  await provider.close!();
  await db.close();
  rmSync(tmp, { recursive: true, force: true });
});

const key = newContentKey();
setSecret('content-key', key.toString('base64'));
const MACHINE = randomUUID();
saveProvider({ address: provider.address, machineId: MACHINE, machineName: 'mini' });
setSecret('refresh-token', provider.first.renew_token);
setSecret('access-token', `${Math.floor(Date.parse(provider.first.expires) / 1000)} ${provider.first.access_token}`);
const conn = connect()!;
await conn.api.call('machines_save', { id: MACHINE, name: 'mini', platform: 'test' });
const target = { machine: MACHINE, session: 's', agent: 'claude', account: 'default', nativeId: '9f9f9f9f-0000-4000-8000-000000000000' };

/** The code with its last character changed. */
const near = (code: string) => code.slice(0, -1) + (code.endsWith('0') ? '1' : '0');

/** What the page does with a code (letIn in web/lib/live.ts), signed in as the same person. */
async function claim(code: string, name = 'Safari on Mac') {
  const s = await wire.codeSecrets(wire.cleanCode(code));
  const got = await conn.api.once('pair_claim', { id: s.id, auth: s.auth, name });
  return { id: got.browser!, key: await wire.unwrapKey(s.wrap, got.wrapped_key, got.browser) };
}

/** A message from that browser, in the database. */
async function send(me: { id: string; key: CryptoKey }, text: string) {
  const row = await wire.sealCommand(me, target, { kind: 'send', text, by: 'user' });
  await conn.api.call('commands_send', row);
  return row.id as string;
}

const DENIED = { code: 'denied' };

/** What the sign-in alone could do past the API, straight to a table. */
const asOwner = (sql: string) => db.transaction(async (tx) => {
  await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: provider.first.person.id })]);
  await tx.exec('set local role authenticated');
  await tx.exec(sql);
});

/** Whether the database still has the browser's row, and has it as removed. */
const removed = async (id: string) =>
  (await db.query('select removed_at is not null as removed from public.sf_browsers where id = $1', [id])).rows[0]?.removed;

test('a browser is let in with what sf and the page each make of a code, and the machine takes what it sends', async () => {
  const { code } = await createBrowserPairing(conn);
  // A code with one character wrong, and the right row with a wrong proof: nothing comes back, and nothing is used up.
  const right = await wire.codeSecrets(wire.cleanCode(code));
  const wrong = await wire.codeSecrets(wire.cleanCode(near(code)));
  for (let i = 0; i < 6; i++) {
    for (const id of [wrong.id, right.id]) await assert.rejects(conn.api.once('pair_claim', { id, auth: wrong.auth, name: 'x' }), /wrong, used/);
  }
  const me = await claim(code);
  assert.equal(me.key.extractable, false);
  await assert.rejects(claim(code), /wrong, used/, 'a code works once');

  // The machine finds the browser, with the signature that it left for it, and opens what the browser sent.
  const trusted = await trustedMachines(conn.api, conn.keys);
  assert.deepEqual(await letInBy(conn.api, trusted, me.id), { name: 'Safari on Mac' });
  const id = await send(me, 'hello');
  const { commands: [row] } = await conn.api.call('commands_take', { machine: MACHINE });
  assert.equal(row.id, id);
  assert.equal((openBrowserCommand(conn.keys, MACHINE, row as any, new SeenIds()).command as { text?: string }).text, 'hello');
});

test('a removed browser is gone for the page, the machine and the database, and nothing brings it back', async () => {
  const me = await claim((await createBrowserPairing(conn)).code);
  const trusted = await trustedMachines(conn.api, conn.keys);
  await conn.api.call('trust_rm', { kind: 'browser', id: me.id });
  assert.deepEqual((await conn.api.call('trust', { browser: me.id })).browsers, [], 'the page reads no row, and drops its key');
  await assert.rejects(letInBy(conn.api, trusted, me.id), /that browser was removed/);
  await assert.rejects(send(me, 'again'), DENIED);
  // The sign-in alone can neither delete the row nor take the mark off it, and is told so.
  await assert.rejects(asOwner(`delete from public.sf_browsers where id = '${me.id}'`), /permission denied/);
  await assert.rejects(asOwner(`update public.sf_browsers set removed_at = null where id = '${me.id}'`), /permission denied/);
  assert.equal(await removed(me.id), true);
  await assert.rejects(send(me, 'again'), DENIED);
});

test('a browser goes when the machine that let it in gets another device key', async () => {
  const me = await claim((await createBrowserPairing(conn)).code, 'Chrome on Linux');
  assert.deepEqual(await letInBy(conn.api, await trustedMachines(conn.api, conn.keys), me.id), { name: 'Chrome on Linux' });
  // sf logout and sf login there.
  newDeviceKey();
  await ensureDeviceKey(conn.api, conn.keys, conn.cfg);
  assert.equal(await removed(me.id), true);
  await assert.rejects(letInBy(conn.api, await trustedMachines(conn.api, conn.keys), me.id), /that browser was removed/);
  // The machine lets a browser in again, under its new key.
  const next = await claim((await createBrowserPairing(conn)).code);
  assert.notEqual(next.id, me.id);
  assert.deepEqual(await letInBy(conn.api, await trustedMachines(conn.api, conn.keys), next.id), { name: 'Safari on Mac' });
});

test('a machine\'s code, as sf makes it, is spent once and opens the content key', async () => {
  const { code } = await createPairing(conn);
  const { Api } = await import('../../../cli/src/sync/api.js');
  // The new machine has no sign-in yet.
  const fresh = () => new Api(conn.cfg);
  await assert.rejects(pairIn(fresh(), near(code)), /wrong, used/);
  assert.deepEqual(await pairIn(fresh(), code), { email: provider.first.person.email, key });
  await assert.rejects(pairIn(fresh(), code), /wrong, used/);
});
