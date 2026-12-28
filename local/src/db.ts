/**
 * The database of sf local: Postgres itself, compiled to run inside Node
 * (PGlite), with sf's own schema (setup/supabase/schema.sql) and stand-ins for
 * the few things of Supabase that the schema uses. So the app's queries, search
 * and access rules are the ones a Supabase project runs, not a copy of them.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PACKAGE_ROOT } from '../../cli/src/util.js';
import { SETUP_VERSION } from '../../setup/src/provision.js';

/** The part of PGlite used here. It isn't one of sf's dependencies: sf local downloads it the first time. */
export interface Sql {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  exec(sql: string): Promise<unknown>;
}
export interface Db extends Sql {
  transaction<T>(run: (tx: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** The one person here. Not a real address: nothing is ever sent to it. */
export const USER = { id: '00000000-0000-4000-8000-000000000001', email: 'you@this.computer' };

const STAND_INS = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
create schema extensions; grant usage on schema extensions to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz default now());
create table auth.sessions (id uuid primary key, user_id uuid not null);
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt() ->> 'sub')::uuid $$;
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
create schema cron;
create function cron.schedule(name text, sched text, command text) returns bigint language sql as $$ select 0::bigint $$;
create schema realtime;
create function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language sql as $$ select $$;
create table public.sf_local (setup text not null);
revoke all on public.sf_local from anon, authenticated;
`;

/**
 * The schema, without the one extension that isn't there: pg_cron, of whose jobs only the one that clears away old
 * commands matters here, and is run on every start (openDb). Around it, the one person and their one sign-in, which every token names (server.ts) and
 * the schema's policies ask for (sf_session_live).
 */
function schema(): string {
  const sql = readFileSync(path.join(PACKAGE_ROOT, 'setup', 'supabase', 'schema.sql'), 'utf8').replace('create extension if not exists pg_cron;', '');
  return `${sql}
create or replace function public.sf_setup_version() returns text language sql immutable as $$ select '${SETUP_VERSION}'::text $$;
insert into public.sf_allowed_emails (email) values ('${USER.email}') on conflict do nothing;
insert into auth.users (id, email) values ('${USER.id}', '${USER.email}') on conflict do nothing;
insert into auth.sessions (id, user_id) values ('${USER.id}', '${USER.id}') on conflict do nothing;`;
}

/** Opens the database in `dir` (in memory without one), with PGlite from the node_modules beside `from`. */
export async function openDb(from: string, dir?: string): Promise<Db> {
  const require = createRequire(from);
  const load = (name: string) => import(pathToFileURL(require.resolve(name)).href);
  const [{ PGlite }, { btree_gin }, { vector }] = await Promise.all([load('@electric-sql/pglite'), load('@electric-sql/pglite/contrib/btree_gin'), load('@electric-sql/pglite-pgvector')]);
  const db: Db = await PGlite.create({ dataDir: dir, extensions: { btree_gin, vector } });
  try {
    const { rows: [{ made }] } = await db.query(`select to_regclass('public.sf_local') is not null as made`);
    if (!made) await db.transaction(async (tx) => void (await tx.exec(STAND_INS)));
    // The schema can run again over itself, so a newer sf brings an older database up to date here too.
    const sql = schema();
    const setup = createHash('sha256').update(sql).digest('hex');
    const { rows: [has] } = await db.query('select setup from public.sf_local');
    if (has?.setup !== setup) {
      await db.exec(sql);
      await db.exec('delete from public.sf_local');
      await db.query('insert into public.sf_local values ($1)', [setup]);
    }
    await db.exec('select public.sf_prune_remote()');
    return db;
  } catch (err) {
    await db.close();
    throw err;
  }
}
