import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Discovery, Machine, SignIn } from '../types.js';
import { contract, type Provider } from './contract.js';
import { fakeProvider } from './fake-provider.js';

contract('fake', async () => {
  const f = await fakeProvider();
  const [first, ending, other] = Array.from({ length: 3 }, () => f.signIn('one@example.com'));
  return { address: f.address, first, second: f.signIn('two@example.com'), ending, other, close: f.close };
});

// Any other provider: SF_API_PROVIDER names a JSON file with an address and four sign-ins (Provider in contract.ts),
// a file because a token on the command line is there for every program to read. Both people have to be made for the
// test: it removes a machine of each, which ends their other sign-ins, as it has to. So it takes nobody who has a machine.
if (process.env.SF_API_PROVIDER) {
  contract('provider', async () => {
    const p: Provider = JSON.parse(readFileSync(process.env.SF_API_PROVIDER!, 'utf8'));
    for (const who of [p.first, p.second]) await unused(p.address, who);
    return p;
  });
}
test('the contract test is only for people who have no machine', async (t) => {
  const f = await fakeProvider();
  t.after(() => f.close!());
  const who = f.signIn('one@example.com');
  await unused(f.address, who);
  const add = (id: string) => fetch(`${f.address}/api/machines_save`, { method: 'POST', headers: { authorization: `Bearer ${who.access_token}` }, body: JSON.stringify({ id, name: 'mine', platform: 'linux-x64' }) });
  assert.equal((await add(randomUUID())).status, 200);
  await assert.rejects(unused(f.address, who), /has a machine/);
});

async function unused(address: string, who: SignIn): Promise<void> {
  const { base, routes = [] }: Discovery = await (await fetch(`${address}/.well-known/session-foundry.json`)).json();
  const way = routes.find((r) => r.operations.includes('machines'));
  const res = await fetch(`${way?.base ?? base}machines`, {
    method: 'POST', body: '{}', headers: { 'content-type': 'application/json', ...way?.headers, authorization: `Bearer ${who.access_token}` },
  });
  const { machines }: { machines: Machine[] } = await res.json();
  if (machines.some((m) => !m.revoked_at)) throw new Error('One of the people for this test has a machine, whose sign-in it would end. Use people made for it.');
}
