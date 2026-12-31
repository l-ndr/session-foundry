import { brotliDecompressSync, deflateRawSync, inflateRawSync } from 'node:zlib';
import { createHash, createCipheriv, createDecipheriv, createHmac, hkdfSync, pbkdf2Sync, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * Client-side encryption. One random 256-bit content key per user encrypts
 * and signs remote control (commands between machines, their live events,
 * agent sign-in states); the provider only ever stores it wrapped with a key
 * derived from the recovery code.
 *
 * Synced session content (records, messages, transcript files) is stored
 * readable, after redaction, so the provider can search it; the native upload
 * writes it (p1. and c0., cli/native/src/crypto.rs; readText and readBlob here).
 *
 * KDF: scrypt, which ships with Node on every platform, so no native module
 * is needed. Parameters are stored with the wrapped key so they can be raised
 * later without breaking old machines.
 */

export interface KdfParams {
  alg: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string; // base64
}

export interface WrappedKey {
  kdf: KdfParams;
  /** base64(iv | ciphertext | tag) of the content key. */
  wrapped: string;
}

const DEFAULT_KDF = { N: 2 ** 17, r: 8, p: 1 };

function deriveWrappingKey(secret: string, kdf: KdfParams): Buffer {
  return scryptSync(secret.normalize('NFKC'), Buffer.from(kdf.salt, 'base64'), 32, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    maxmem: 256 * kdf.N * kdf.r + 1024 * 1024,
  });
}

export function newContentKey(): Buffer {
  return randomBytes(32);
}

export function wrapKey(contentKey: Buffer, secret: string, params = DEFAULT_KDF): WrappedKey {
  const kdf: KdfParams = { alg: 'scrypt', ...params, salt: randomBytes(16).toString('base64') };
  const wk = deriveWrappingKey(secret, kdf);
  return { kdf, wrapped: seal(wk, contentKey, 'sf-key-wrap').toString('base64') };
}

/** Throws if the secret is wrong. */
export function unwrapKey(w: WrappedKey, secret: string): Buffer {
  const wk = deriveWrappingKey(secret, w.kdf);
  try {
    return open(wk, Buffer.from(w.wrapped, 'base64'), 'sf-key-wrap');
  } catch {
    throw new Error('That does not open the key.');
  }
}

/** Separate keys for separate jobs, all derived from the content key. */
export interface Keys {
  enc: Buffer;
  sign: Buffer;
}

export function deriveKeys(contentKey: Buffer): Keys {
  const sub = (info: string) => Buffer.from(hkdfSync('sha256', contentKey, Buffer.alloc(0), info, 32));
  return { enc: sub('sf-enc-v1'), sign: sub('sf-sign-v1') };
}

export function seal(key: Buffer, plain: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, ct, c.getAuthTag()]);
}

export function open(key: Buffer, sealed: Buffer, aad: string): Buffer {
  const iv = sealed.subarray(0, 12);
  const tag = sealed.subarray(sealed.length - 16);
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(tag);
  return Buffer.concat([d.update(sealed.subarray(12, sealed.length - 16)), d.final()]);
}

// A free database holds little, so text over a few hundred bytes is
// compressed before it is encrypted (e2) when that makes it smaller.
const COMPRESS_FROM = 512;

/**
 * Encrypts one record. `aad` binds it to where it belongs (for example the
 * session id and line number), so rows can't be swapped around unnoticed.
 */
export function encryptText(keys: Keys, text: string, aad: string): string {
  const plain = Buffer.from(text, 'utf8');
  if (plain.length >= COMPRESS_FROM) {
    const packed = deflateRawSync(plain);
    if (packed.length < plain.length) return 'e2.' + seal(keys.enc, packed, aad).toString('base64');
  }
  return 'e1.' + seal(keys.enc, plain, aad).toString('base64');
}

// Plain records are refused: anyone with the sign-in alone could write one,
// and encryption is what proves a record came from your machines.
export function decryptText(keys: Keys | null, stored: string, aad: string): string {
  if (stored.startsWith('p1.')) throw new Error('Refused an unencrypted record (it was not written by sf on your machines).');
  const version = stored.slice(0, 3);
  if (version !== 'e1.' && version !== 'e2.') throw new Error('Unknown record format (a newer sf may have written it; update sf)');
  if (!keys) throw new Error('This record is encrypted and no key is loaded. Run sf login.');
  const plain = open(keys.enc, Buffer.from(stored.slice(3), 'base64'), aad);
  return (version === 'e2.' ? inflateRawSync(plain) : plain).toString('utf8');
}

/** Reads a synced session record (p1.). */
export function readText(stored: string): string {
  if (!stored.startsWith('p1.')) throw new Error('Unknown record format (another version of sf wrote it; run sf upgrade)');
  return stored.slice(3);
}

/**
 * More than a file sf writes unpacks to: a transcript goes up in files of 4 MB
 * and the line that fills each, and one over 100 MB stays on its machine
 * unless its owner allows it (FILE_BYTES and MAX_MB in cli/native/src/engine.rs).
 */
const MAX_UNPACKED = 200_000_000;

/**
 * Reads a transcript or document file (c0.). A teammate's file is theirs to
 * write, and a few bytes can unpack to gigabytes: one that unpacks to more
 * than `max` bytes is refused before it takes the memory.
 */
export function readBlob(stored: Buffer, max = MAX_UNPACKED): string {
  if (stored.subarray(0, 3).toString('latin1') !== 'c0.') throw new Error('Unknown file format (another version of sf wrote it; run sf upgrade)');
  try {
    return brotliDecompressSync(stored.subarray(3), { maxOutputLength: max }).toString('utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') throw err;
    throw new Error(`A file in the cloud unpacks to more than ${Math.round(max / 1e6)} MB, which is more than sf writes, so it was not read.`);
  }
}

export function sign(keys: Keys, message: string): string {
  return createHmac('sha256', keys.sign).update(message).digest('base64url');
}

export function verify(keys: Keys, message: string, signature: string): boolean {
  const want = Buffer.from(sign(keys, message));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Pairing codes (sf trust machine): 12 characters of Crockford's base32, 60
 * bits, shown as XXXX-XXXX-XXXX. No character of a code is stored or sent
 * anywhere: the provider gets only what pairingSecrets makes of all 12. Typing is
 * forgiving: case, dashes and spaces don't matter, and O, I and L read as 0,
 * 1 and 1.
 */
const PAIR_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function newPairingCode(): string {
  let s = '';
  for (let i = 0; i < 12; i++) s += PAIR_ALPHABET[randomInt(PAIR_ALPHABET.length)];
  return s.replace(/(.{4})(?=.)/g, '$1-');
}

/** The code as XXXX-XXXX-XXXX, or undefined if it can't be one. */
export function normalizePairingCode(code: string): string | undefined {
  const raw = code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (raw.length !== 12 || [...raw].some((c) => !PAIR_ALPHABET.includes(c))) return undefined;
  return raw.replace(/(.{4})(?=.)/g, '$1-');
}

/**
 * What a pairing code turns into on the machines: `id` (the name of its row in
 * the cloud), `auth` (sent there to spend the code, which keeps only its
 * SHA-256) and `wrap` (the key the content key travels under). All three come
 * from what scrypt makes of the whole code, so none of them says anything
 * about the code or about the other two, and guessing the code back from one
 * means trying all 60 bits of it, slowly. Neither the provider nor anyone who
 * reads what it keeps learns the code or the key.
 */
export function pairingSecrets(code: string): { id: string; auth: string; wrap: Buffer } {
  const c = normalizePairingCode(code);
  if (!c) throw new Error('That is not a one-time code (it looks like XXXX-XXXX-XXXX).');
  return codeParts(scryptSync(c.replaceAll('-', ''), 'sf-pair-v2', 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }));
}

/** What the provider keeps of a code: its row's name, and the SHA-256 of what spends it. */
export const pairingRow = (s: { id: string; auth: string }) => ({ id: s.id, auth_hash: createHash('sha256').update(s.auth).digest('hex') });

/**
 * The same for a browser's code (sf trust browser). PBKDF2, since
 * browsers have no scrypt; web/lib/wire.ts does the same there. `app`: one for an app
 * (--app), which finds nothing where a browser's is asked for, nor the other way round.
 */
export function browserPairingSecrets(code: string, app = false): { id: string; auth: string; wrap: Buffer } {
  const c = normalizePairingCode(code)!.replaceAll('-', '');
  return codeParts(pbkdf2Sync(c, app ? 'sf-pair-app-v1' : 'sf-pair-browser-v2', 600_000, 32, 'sha256'));
}

/**
 * A code's three values, cut from 80 bytes that HKDF makes of the slow
 * function's 32. The slow function isn't asked for the 80 itself: PBKDF2 does
 * all its work again for every 32 bytes, which a browser would wait for and
 * someone guessing codes would not, since the first 32 are enough to check a guess.
 */
function codeParts(slow: Buffer): { id: string; auth: string; wrap: Buffer } {
  const out = Buffer.from(hkdfSync('sha256', slow, Buffer.alloc(0), 'sf-pair-parts', 80));
  return { id: out.subarray(0, 16).toString('hex'), auth: out.subarray(16, 48).toString('hex'), wrap: out.subarray(48) };
}

export function sealForPairing(contentKey: Buffer, wrap: Buffer): string {
  return seal(wrap, contentKey, 'sf-pair-key').toString('base64');
}

/** Throws if the code is not the one the key was sealed for. */
export function openFromPairing(sealed: string, wrap: Buffer): Buffer {
  const key = open(wrap, Buffer.from(sealed, 'base64'), 'sf-pair-key');
  if (key.length !== 32) throw new Error('The key from the other machine is damaged.');
  return key;
}

/** A recovery code people can write down: 6 groups of 5 from an unambiguous alphabet (~150 bits). */
export function newRecoveryCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 30; i++) {
    // randomInt draws without the bias a plain modulo of a byte would have.
    s += alphabet[randomInt(alphabet.length)];
    if (i % 5 === 4 && i < 29) s += '-';
  }
  return s;
}
