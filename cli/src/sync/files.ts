/**
 * `sf files`: the documents sessions wrote (specs, reports, notes), as the
 * native upload left them (cli/native/src/files.rs): one sf_files row each, the
 * text redacted and compressed in Storage at <user>/<session>/files/<name>.
 * Only reads; every upload is the native program's.
 */
import { readBlob } from './crypto.js';
import { BUCKET } from './engine.js';
import type { Supabase } from './supabase.js';

export interface SessionFile {
  /** sf_sessions.id */
  session_id: string;
  /** Whose it is: set for every row; a team member's file is read through sf-api. */
  owner_id?: string;
  machine_id: string;
  /** Relative to the session's folder, from ~, or absolute. */
  path: string;
  /** The Storage object under <user>/<session>/files/. */
  name: string;
  size_bytes: number;
  updated_at: string;
}

const COLUMNS = 'select=session_id,owner_id,machine_id,path,name,size_bytes,updated_at';

/** A document goes up only if it is 1 MB or less (MAX_FILE in cli/native/src/files.rs); this is room for any of them. */
const MAX_DOCUMENT = 20_000_000;

/** One session's files, newest first. */
export async function sessionFiles(sb: Supabase, sessionId: string): Promise<SessionFile[]> {
  return sb.selectAll<SessionFile>('sf_files', `${COLUMNS}&session_id=eq.${encodeURIComponent(sessionId)}&order=updated_at.desc,id.asc`);
}

/** The latest files of every session, newest first. */
export async function recentFiles(sb: Supabase, n: number): Promise<SessionFile[]> {
  return sb.selectAll<SessionFile>('sf_files', `${COLUMNS}&order=updated_at.desc,id.asc`, { limit: n });
}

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
export async function fileText(sb: Supabase, f: SessionFile): Promise<string> {
  const me = await sb.userId();
  // A team member's file: sf-api checks the grant (sf:ReadFiles), logs it, and signs a link.
  const data =
    f.owner_id && f.owner_id !== me
      ? await sb.downloadLink((await sb.invoke<{ links: string[] }>('sf-api/storage_links', { id: f.session_id, file: f.name })).links[0])
      : await sb.download(BUCKET, `${me}/${f.session_id}/files/${f.name}`);
  return readBlob(data, MAX_DOCUMENT);
}
