// Taking your data with you (Settings, Your data). It reads as the person, under
// row-level security.

import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fileText, MAX_DOCUMENT, MAX_PART, record } from './stored.ts';
import { pages } from './pages.ts';

const BUCKET = 'sf-traces';

/** The tables with a person's own rows, and the columns worth giving: no keys, nothing sf encrypts for its machines. */
type Table = readonly [type: string, table: string, columns: string, order: string];
const TABLES: Table[] = [
  ['machine', 'sf_machines', 'id,name,platform,last_seen,revoked_at', 'id'],
  ['browser', 'sf_browsers', 'name,created_at', 'created_at,id'],
  ['token', 'sf_tokens', 'name,created_at,last_used_at,scope', 'created_at,id'],
  ['skill', 'sf_skills', 'name,description,body,version,created_at,updated_at,deleted_at', 'name'],
  ['skill_version', 'sf_skill_versions', '*', 'name,version'],
];

/**
 * Everything kept about a person, one JSON object a line, so it can be sent as
 * it is read however much there is. The last line is {"type":"end"}: a file
 * without it was cut short. Whole transcripts are large and come only when
 * asked for. Teammates' sessions, which this person may read, are not theirs.
 */
export async function* exportLines(
  person: { id: string; email: string }, db: SupabaseClient, transcripts: boolean, extra: readonly Table[],
): AsyncGenerator<string> {
  const line = (type: string, o: object) => `${JSON.stringify({ type, ...o })}\n`;
  async function* rows(table: string, columns: string, order: string, sessions?: string[]): AsyncGenerator<any> {
    const results = pages<any>((from, to, options) => {
      let q = db.from(table).select(columns, options);
      // sf_tokens only grants access to its public columns. Its owner-only policy
      // filters the rows, and even a WHERE on owner_id would require a grant.
      if (table !== 'sf_tokens') q = q.eq('owner_id', person.id);
      if (sessions) q = q.in('session_id', sessions);
      for (const col of order.split(',')) q = q.order(col);
      return q.range(from, to);
    });
    for await (const data of results) yield* data;
  }
  const file = async (path: string, max: number) => {
    const { data, error } = await db.storage.from(BUCKET).download(path);
    if (error) throw new Error('not in the cloud');
    return fileText(Buffer.from(await data.arrayBuffer()), max);
  };
  /** A file that can't be read is said so in its line; the rest still comes. */
  const orWhy = (p: Promise<string>) => p.then((text) => ({ text }), (err: Error) => ({ error: err.message }));

  yield line('account', { id: person.id, email: person.email, exported_at: new Date().toISOString() });
  for (const [type, table, columns, order] of [...extra, ...TABLES]) for await (const r of rows(table, columns, order)) yield line(type, r);
  const { data: teams, error } = await db.rpc('sf_permission_ls');
  if (error) throw new Error(`sf_permission_ls: ${error.message}`);
  for (const t of teams?.teams ?? []) yield line('team', { team: t.team, roles: t.roles });

  const ids: string[] = [];
  const whole: [string, string[]][] = [];
  for await (const s of rows('sf_sessions', 'id,machine_id,agent,account,native_id,meta,created_at,updated_at,deleted_at,chunks', 'id')) {
    const { chunks, meta, ...rest } = s;
    ids.push(s.id);
    if (transcripts && chunks != null) {
      const names = record(chunks);
      if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || !/^[\w-]+$/.test(name))) {
        throw new Error('Invalid transcript list');
      }
      whole.push([s.id, names]);
    }
    yield line('session', { ...rest, meta: record(meta) });
  }
  for (let i = 0; i < ids.length; i += 50) {
    const some = ids.slice(i, i + 50);
    for await (const m of rows('sf_messages', 'session_id,seq,body', 'session_id,seq', some)) yield line('message', { session_id: m.session_id, seq: m.seq, body: record(m.body) });
    for await (const m of rows('sf_steps', 'session_id,seq,turn,body', 'session_id,seq', some)) yield line('steps', { session_id: m.session_id, seq: m.seq, turn: m.turn, body: record(m.body) });
  }
  for await (const f of rows('sf_files', 'session_id,path,name,size_bytes,updated_at', 'id')) {
    yield line('document', { session_id: f.session_id, path: f.path, updated_at: f.updated_at, ...(await orWhy(file(`${person.id}/${f.session_id}/files/${f.name}`, MAX_DOCUMENT))) });
  }
  if (transcripts) {
    for (const [id, names] of whole) {
      for (const [part, name] of names.entries()) yield line('transcript', { session_id: id, part, ...(await orWhy(file(`${person.id}/${id}/${name}`, MAX_PART))) });
    }
  }
  yield line('end', { transcripts });
}
