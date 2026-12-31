/**
 * `sf files`: the documents sessions wrote (specs, reports, notes), as the
 * native upload left them (cli/native/src/files.rs), the text redacted and compressed.
 * Only reads; every upload is the native program's.
 */
import { readBlob } from './crypto.js';
import type { SessionFile } from '../../../api/types.js';
import type { Api } from './api.js';

export type { SessionFile };

/** A document goes up only if it is 1 MB or less (MAX_FILE in cli/native/src/files.rs); this is room for any of them. */
const MAX_DOCUMENT = 20_000_000;

/** One session's files, newest first. */
export const sessionFiles = (api: Api, session_id: string): Promise<SessionFile[]> => api.all('files', { session_id });

/** The latest files of every session, newest first. */
export const recentFiles = (api: Api, n: number): Promise<SessionFile[]> => api.all('files', {}, n);

/** The file by its path: exact, else the one path that ends with it (a name, or part of a path). */
export function findFile(files: SessionFile[], wanted: string): SessionFile {
  const exact = files.find((f) => f.path === wanted);
  if (exact) return exact;
  const w = wanted.replace(/^\.\//, '');
  const ends = files.filter((f) => f.path === w || f.path.endsWith('/' + w));
  if (ends.length === 1) return ends[0];
  if (ends.length > 1) throw new Error(`"${wanted}" matches ${ends.length} files: ${ends.map((f) => f.path).join(', ')}. Give more of the path.`);
  throw new Error(`No file "${wanted}" in that session. sf files <id> lists them.`);
}

/** A file's text, as uploaded (redacted). */
export async function fileText(api: Api, f: SessionFile): Promise<string> {
  let text = '';
  await api.files(f.session_id, 'documents', [f.name], (data) => void (text = readBlob(data, MAX_DOCUMENT)));
  return text;
}
