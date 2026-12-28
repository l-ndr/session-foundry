import { rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';

/** Makes `file` one that is there but that nobody can read, not even root: a link to itself. Remove it to write it again. */
export function unreadable(file: string) {
  rmSync(file, { force: true });
  symlinkSync(path.basename(file), file);
}
