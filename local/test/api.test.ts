import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { contract } from '../../api/test/contract.js';
import { PACKAGE_ROOT } from '../../cli/src/util.js';
import { openDb, USER } from '../src/db.js';
import { serve } from '../src/server.js';

/** sf local as a provider: the contract, and what holds for a server that only this computer reaches. */

const files = mkdtempSync(path.join(os.tmpdir(), 'sf-local-api-'));
const db = await openDb(path.join(PACKAGE_ROOT, 'package.json'));
const local = await serve(db, { files, secret: 'made up for the test' });
after(async () => {
  await local.close();
  await db.close();
  rmSync(files, { recursive: true, force: true });
});
const ask = (op: string, body: object, token?: string) =>
  fetch(`${local.url}/api/v1/${op}`, { method: 'POST', headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body) });

test('the link signs in once for each who opens it, and logging out ends that one alone', async () => {
  assert.equal((await ask('login_finish', { ticket: 'guess' })).status, 403);
  assert.equal((await ask('login_start', { email: USER.email })).status, 403);
  const [a, b] = await Promise.all([1, 2].map(async () => (await ask('login_finish', { ticket: local.linkToken })).json())) as any[];
  assert.equal(a.person.id, USER.id);
  assert.equal((await ask('ls', {}, a.renew_token)).status, 401, 'a renewal token reads nothing');
  assert.equal((await ask('logout', {}, a.access_token)).status, 200);
  assert.equal((await ask('ls', {}, a.access_token)).status, 401);
  assert.equal((await ask('ls', {}, b.access_token)).status, 200);
});

test('it answers only by its own address', async () => {
  const { access_token } = await local.signIn();
  for (const [method, where] of [['GET', '/.well-known/session-foundry.json'], ['POST', '/api/v1/ls']]) {
    const status = await new Promise((ok, fail) => request({ port: local.port, host: '127.0.0.1', method, path: where, headers: { host: `evil.example:${local.port}`, authorization: `Bearer ${access_token}` } }, (r) => ok(r.resume().statusCode)).on('error', fail).end(method === 'POST' ? '{}' : undefined));
    assert.equal(status, 404, where);
  }
});

contract('sf local', async () => {
  const second = { id: randomUUID(), email: 'second@example.test' };
  await db.query('insert into public.sf_allowed_emails (email) values ($1)', [second.email]);
  await db.query('insert into auth.users (id, email) values ($1, $2)', [second.id, second.email]);
  return {
    address: local.url, first: await local.signIn(), second: await local.signIn(second), ending: await local.signIn(), other: await local.signIn(),
    expired: (await local.signIn(USER, -1)).access_token,
  };
});
