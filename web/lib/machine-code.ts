// A one-time code for adding a machine, which sf login takes there in place of an emailed one. Here is what
// the server makes of it; app/app/machines/add/actions.ts gives the database that, never the code. The code
// brings no key: this app never has the one your machines share, so the new machine asks for the recovery code.
// sf's side is newPairingCode and pairingSecrets in cli/src/sync/crypto.ts, and cli/test/pair.test.ts runs
// the two against each other.

import { createHash, hkdfSync, randomInt, scrypt } from 'node:crypto';
import { promisify } from 'node:util';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const slowly = promisify<string, string, number, object, Buffer>(scrypt);

/** 60 random bits, as XXXX-XXXX-XXXX. */
export const newCode = () => Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('').replace(/(.{4})(?=.)/g, '$1-');

/** The name of the code's row and the hash of its proof. Both come from the whole code, slowly, and neither gives it back. */
export async function codeRow(code: string): Promise<{ p_id: string; p_auth_hash: string }> {
  const slow = await slowly(code.replaceAll('-', ''), 'sf-pair-v2', 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const out = Buffer.from(hkdfSync('sha256', slow, Buffer.alloc(0), 'sf-pair-parts', 80));
  return { p_id: out.subarray(0, 16).toString('hex'), p_auth_hash: createHash('sha256').update(out.subarray(16, 48).toString('hex')).digest('hex') };
}
