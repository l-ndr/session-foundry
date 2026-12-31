import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * A throwaway Postgres with just enough of Supabase (auth.uid(), auth.jwt(),
 * auth.sessions, the anon/authenticated roles, Storage's tables, realtime.send) to load
 * providers/supabase/schema.sql and check its policies and functions for real, which the
 * fake REST server in fake-supabase.ts can't. pg_cron is a stand-in too. Every
 * user is signed in from the start, in a session with the user's own id, which
 * `as` puts in the token; a test ends that sign-in by deleting the row from
 * auth.sessions, as Supabase Auth does, and names another with `jwt`. Needs
 * Postgres 15+ with pgvector (apt: postgresql-16-pgvector);
 * `why` says what is missing when it can't start, and the tests skip.
 */

export interface Pg {
  /** Runs SQL as the database owner and returns psql's unaligned output. */
  sql(text: string): string;
  /** Runs SQL as a signed-in user (role authenticated, auth.uid() = user), in one transaction. `jwt` adds claims to the token, or replaces them. */
  as(user: string, text: string, jwt?: Record<string, unknown>): string;
  /** The same, but returns the error message instead of throwing. */
  tryAs(user: string, text: string, jwt?: Record<string, unknown>): { out: string; error?: string };
  /** Starts the same without waiting for it, for two at once; psql's exit code when it is done. */
  start(user: string, text: string, jwt?: Record<string, unknown>): Promise<number | null>;
  stop(): void;
}

function binDir(): string | undefined {
  const fromConfig = spawnSync('pg_config', ['--bindir'], { encoding: 'utf8' });
  const candidates = [process.env.SF_PG_BIN, fromConfig.status === 0 ? fromConfig.stdout.trim() : undefined];
  try {
    for (const v of readdirSync('/usr/lib/postgresql').sort().reverse()) candidates.push(`/usr/lib/postgresql/${v}/bin`);
  } catch {
    /* not Debian's layout */
  }
  return candidates.find((d) => d && existsSync(path.join(d, 'initdb')) && existsSync(path.join(d, 'postgres')));
}

/** Supabase's roles, which the whole server has. */
const ROLES = 'create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;';

/** The rest of the stand-ins, which each database has: `sql` with \\connect makes another (database.test.ts). */
export const STAND_INS = `
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
create schema extensions; grant usage on schema extensions to anon, authenticated, service_role;
create schema auth; grant usage on schema auth to anon, authenticated, service_role;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz default now());
create table auth.sessions (id uuid primary key, user_id uuid not null references auth.users on delete cascade);
alter table auth.sessions enable row level security;
create function auth.first_session() returns trigger language plpgsql as $$ begin insert into auth.sessions values (new.id, new.id); return null; end $$;
create trigger first_session after insert on auth.users for each row execute function auth.first_session();
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create schema storage; grant usage on schema storage to anon, authenticated, service_role;
create table storage.buckets (id text primary key, name text, public boolean);
create table storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text, name text);
alter table storage.objects enable row level security;
grant all on storage.objects to anon, authenticated;
create function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
create schema cron;
create function cron.schedule(name text, sched text, command text) returns bigint language sql as $$ select 1::bigint $$;
create schema realtime;
create function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language sql as $$ select $$;
`;

/** A project made since Supabase grants its API roles nothing of a new table by itself: the schema has to. One from before has it all, which is what the schema has to take away. */
export const NEW_PROJECT = STAND_INS.replace(/^alter default privileges.*\n/gm, '');

export function startPg(standIns = STAND_INS): { pg?: Pg; why?: string } {
  if (process.getuid?.() === 0) return { why: 'Postgres does not run as root' };
  const bin = binDir();
  if (!bin) return { why: 'no Postgres binaries (initdb, postgres)' };
  const dir = mkdtempSync(path.join(os.tmpdir(), 'sf-pg-'));
  const data = path.join(dir, 'data');
  const init = spawnSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'postgres', '-A', 'trust', '--no-sync', '-E', 'UTF8'], { encoding: 'utf8' });
  if (init.status !== 0) return { why: `initdb failed: ${init.stderr.slice(0, 300)}` };
  const port = String(20000 + Math.floor(Math.random() * 20000));
  const server: ChildProcess = spawn(
    path.join(bin, 'postgres'),
    ['-D', data, '-k', dir, '-p', port, '-c', 'listen_addresses=', '-c', 'fsync=off'],
    { stdio: 'ignore' },
  );
  const psql = path.join(bin, 'psql');
  const run = (text: string) => {
    const r = spawnSync(psql, ['-h', dir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'], { input: text, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) throw new Error((r.stderr || r.stdout).trim());
    return r.stdout.trim();
  };
  const stop = () => {
    server.kill('SIGINT');
    spawnSync(path.join(bin, 'pg_ctl'), ['-D', data, 'stop', '-m', 'immediate'], { stdio: 'ignore' });
    rmSync(dir, { recursive: true, force: true });
  };
  for (let i = 0; ; i++) {
    if (spawnSync(path.join(bin, 'pg_isready'), ['-h', dir, '-p', port, '-q']).status === 0) break;
    if (i > 100) {
      stop();
      return { why: 'Postgres did not start' };
    }
    spawnSync('sleep', ['0.1']);
  }
  try {
    run(ROLES + standIns);
    run('create extension vector with schema extensions');
  } catch (err) {
    stop();
    return { why: `pgvector is missing: ${(err as Error).message.slice(0, 200)}` };
  }
  let schema = readFileSync(new URL('../../../providers/supabase/schema.sql', import.meta.url), 'utf8').replace('create extension if not exists pg_cron;', '');
  // halfvec came in pgvector 0.7; older ones (Ubuntu 24.04 ships 0.6) get vector, which works the same here.
  if (!run(`select 1 from pg_type where typname = 'halfvec'`)) schema = schema.replace(/halfvec_cosine_ops/g, 'vector_cosine_ops').replace(/halfvec/g, 'vector');
  try {
    run(schema);
  } catch (err) {
    stop();
    throw err;
  }
  const wrap = (user: string, text: string, jwt: Record<string, unknown> = {}) =>
    `begin;\nset local role authenticated;\nselect set_config('request.jwt.claim.sub', '${user}', true), set_config('request.jwt.claims', '${JSON.stringify({ sub: user, session_id: user, ...jwt })}', true) \\g /dev/null\n${text.trim().replace(/;?$/, ';')}\ncommit;`;
  return {
    pg: {
      sql: run,
      as: (user, text, jwt) => run(wrap(user, text, jwt)),
      tryAs: (user, text, jwt) => {
        try {
          return { out: run(wrap(user, text, jwt)) };
        } catch (err) {
          return { out: '', error: (err as Error).message };
        }
      },
      start: (user, text, jwt) =>
        new Promise((resolve) => {
          const child = spawn(psql, ['-h', dir, '-p', port, '-U', 'postgres', '-d', 'postgres', '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'], { stdio: ['pipe', 'ignore', 'ignore'] });
          child.on('close', resolve);
          child.stdin.end(wrap(user, text, jwt));
        }),
      stop,
    },
  };
}
