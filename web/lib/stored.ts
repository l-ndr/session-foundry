// How sf stores what it uploads (cli/src/sync/crypto.ts), read back for the export.

import { brotliDecompressSync } from 'node:zlib';

/** Stored records are "p1." + JSON (cli/src/sync/crypto.ts); anything else is given as it is. */
export function record(stored: string | null): unknown {
  if (!stored?.startsWith('p1.')) return stored;
  try {
    return JSON.parse(stored.slice(3));
  } catch {
    return stored;
  }
}

/**
 * The most a stored file may open to. sf uploads a document of up to 1 MB, and cuts a transcript into parts of
 * 4 MB and the line that ends one, so these leave room. A few bytes of brotli can claim any size, and a file in
 * a teammate's session is theirs to write.
 */
export const MAX_DOCUMENT = 20 * 1024 ** 2;
export const MAX_PART = 128 * 1024 ** 2;

/** Stored files are "c0." + brotli. */
export function fileText(stored: Buffer, max: number): string {
  if (stored.subarray(0, 3).toString('latin1') !== 'c0.') throw new Error('unknown file format');
  try {
    return brotliDecompressSync(stored.subarray(3), { maxOutputLength: max }).toString('utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new Error(`it opens to more than ${max / 1024 ** 2} MB`);
    throw err;
  }
}
