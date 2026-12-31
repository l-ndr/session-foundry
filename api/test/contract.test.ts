import { readFileSync } from 'node:fs';
import { contract, type Provider } from './contract.js';
import { fakeProvider } from './fake-provider.js';

contract('fake', async () => {
  const f = await fakeProvider();
  const [first, ending, other] = Array.from({ length: 3 }, () => f.signIn('one@example.com'));
  return { address: f.address, first, second: f.signIn('two@example.com'), ending, other, close: f.close };
});

// Any other provider: SF_API_PROVIDER names a JSON file with an address and four sign-ins (Provider in contract.ts),
// a file because a token on the command line is there for every program to read. Use people made for the test:
// it ends their other sign-ins.
if (process.env.SF_API_PROVIDER) contract('provider', async () => JSON.parse(readFileSync(process.env.SF_API_PROVIDER!, 'utf8')) as Provider);
