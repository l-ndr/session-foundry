-- Session Foundry schema for a Supabase project.
-- `sf setup --provider supabase` runs this for you; you can also paste it into the SQL editor.
-- Safe to run more than once.
--
-- Everything is owned by one auth user and guarded by row-level security.
-- Session text is redacted on your machines and stored readable, so it can
-- be searched here (see "Search" below).
-- Remote control (commands, live events, account reports) is encrypted and
-- signed with the content key.

-- Who may have an account at all. Sign-ups by anyone else are rejected
-- by the trigger below, even if public sign-up is left on.
create table if not exists public.sf_allowed_emails (
  email text primary key,
  -- Let in by a team's invite: for as long as the invite is open, and no longer.
  invited boolean not null default false
);
alter table public.sf_allowed_emails enable row level security;
revoke all on public.sf_allowed_emails from anon, authenticated;
-- No policies: not readable or writable through the API.

-- An address that only a team's invite let in may sign up while an invite to it is open
-- (7 days, as for joining): one that ran out, or was cancelled, lets nobody in.
create or replace function public.sf_guard_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.sf_allowed_emails a where lower(a.email) = lower(new.email)
      and (not a.invited or exists (select 1 from public.sf_members m
        where m.email = lower(a.email) and m.joined_at is null and m.invited_at > now() - interval '7 days'))) then
    raise exception 'sign-up is closed';
  end if;
  return new;
end $$;

-- Dropping the trigger first takes an exclusive lock on auth.users. An
-- upload can already hold sf_sessions and need users for a foreign key.
-- Replacing the trigger in place lets that check finish during setup.
create or replace trigger sf_guard_signup before insert on auth.users
  for each row execute function public.sf_guard_signup();

-- The content key, wrapped by the recovery code. by_passphrase is from an sf before 0.4, which
-- wrapped it with a passphrase too; sf trust recovery empties it.
create table if not exists public.sf_keyring (
  owner_id uuid primary key default auth.uid() references auth.users on delete cascade,
  by_passphrase jsonb,
  by_recovery jsonb not null,
  created_at timestamptz not null default now(),
  rotated_at timestamptz
);
alter table public.sf_keyring alter column by_passphrase drop not null;

create table if not exists public.sf_machines (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  -- Printed in terminals, written into agents' prompts and typed after --on, so only these characters.
  -- The machine signs it with the content key (name_tag, made like device_key_tag below): your other
  -- machines use a name only while its tag fits, so a Supabase login alone can't rename or swap them.
  name text not null constraint sf_machines_name_safe check (name ~ '^[A-Za-z0-9_.-]{1,63}$'),
  name_tag text,
  platform text not null,
  last_seen timestamptz not null default now(),
  revoked_at timestamptz,
  -- Its public signing key for remote control, tagged with a MAC from the
  -- content key so a Supabase login alone can't register a key of its own.
  device_key text,
  device_key_tag text,
  -- How busy it is, from its heartbeat, so sf new can suggest a less busy
  -- machine: plain numbers only, no user content.
  cpus smallint,
  load1 real,
  mem_free_pct smallint,
  load_at timestamptz,
  -- Whether each agent account here is signed in (sf accounts --all),
  -- encrypted with the content key; tokens never leave the machine.
  accounts text,
  accounts_at timestamptz,
  -- Its X25519 public key: what teammates seal commands and live events to,
  -- since they don't share its content key.
  seal_key text,
  -- What its owner offers the team (sf team put machine), kept here so the
  -- database can refuse early and say why: teammates with the grant may send to,
  -- approve, stop and attach to its sessions, and start them. It is an offer only:
  -- the machine takes their commands once its owner agreed there with their keys
  -- (remote.json), and still needs sf remote on.
  team_commands boolean not null default false,
  team_start boolean not null default false,
  -- A new value whenever the team or either of those changes, set by sf_machine_guard
  -- and by nothing else. The machine's own yes names the offer it was given for, so
  -- one switched off and on again in the database brings no yes back.
  team_offer uuid
);

create index if not exists sf_machines_owner on public.sf_machines (owner_id);

-- Browsers that may open sessions from the web app (`sf trust browser`).
-- Each has a key of its own, which every machine of the owner makes again from the
-- content key and the browser's id, so nothing secret is kept here. Only
-- app_browser_claim adds one, on the word of the machine that made its code:
-- that machine's signature over the browser's id, which the owner's machines check
-- before they take anything from the browser (cli/src/remote/browser.ts).
-- An app that a machine let in (`sf trust app`) is a row here too, with a
-- signature and a key of its own kind; its token names it (sf_tokens.app).
-- A row is never deleted. Removing a browser sets removed_at, for good, so its id
-- can't be let in a second time, and its owner reads it no more (sf_read).
create table if not exists public.sf_browsers (
  id uuid primary key,
  owner_id uuid not null references auth.users on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  -- The machine that let it in. Not a reference: were that machine's row deleted,
  -- this row would go with it, and the browser's id would be free again.
  machine_id uuid not null,
  sig text not null,
  removed_at timestamptz
);
create index if not exists sf_browsers_owner on public.sf_browsers (owner_id);

create table if not exists public.sf_sessions (
  id text primary key,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  machine_id uuid not null references public.sf_machines on delete cascade,
  agent text not null,
  account text not null,
  native_id text not null,
  -- JSON after "p1.": title, cwd, branch, last message, file name.
  meta text not null,
  line_count integer not null default 0,
  size_bytes bigint not null default 0,
  imported boolean not null default false,
  created_at timestamptz,
  updated_at timestamptz not null,
  deleted_at timestamptz,
  -- Its transcript files in Storage, in order ("p1." JSON); null until the first upload.
  chunks text,
  -- For sf ls and sf inbox: running, waiting, idle, error; and where it runs.
  state text,
  host_machine uuid,
  state_at timestamptz,
  -- How far it is, from its machine about once a minute while a turn runs (cli/native/src/progress.rs):
  -- the agent's plan or its latest step, redacted ("p1." JSON); and when it last moved, null between turns.
  progress text,
  progress_at timestamptz,
  synced_at timestamptz,
  -- Transcript files being taken away (sf_prune).
  prune_chunks text,
  -- The id becomes part of paths, in Storage and on the machines that read it,
  -- so it may not hold a slash or start with a dot. sf-api and sf check it too.
  constraint sf_sessions_id_safe check (id ~ '^[A-Za-z0-9_][A-Za-z0-9_.:-]*$')
);

-- Keep retired names until Storage confirms deletion. New uploads use fresh names.
create or replace function public.sf_prune(session text, expected text, finished boolean) returns boolean
language plpgsql security invoker set search_path = '' as $$
begin
  if finished then
    update public.sf_sessions set prune_chunks = null
      where owner_id = (select auth.uid()) and id = session and prune_chunks = expected;
  else
    update public.sf_sessions set prune_chunks = chunks, chunks = null
      where owner_id = (select auth.uid()) and id = session and chunks = expected and prune_chunks is null
        and left(meta, 3) = 'p1.' and (public.sf_json(meta) -> 'local') = 'true'::jsonb;
  end if;
  return found;
end $$;
revoke execute on function public.sf_prune(text, text, boolean) from public, anon;
grant execute on function public.sf_prune(text, text, boolean) to authenticated;

create index if not exists sf_sessions_updated on public.sf_sessions (owner_id, updated_at desc);

-- Commands between machines. The body is encrypted with the content key and
-- the row is signed by the sender's device key; the target checks both. A
-- browser's is encrypted with that browser's key, which also proves who sent it.
create table if not exists public.sf_commands (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  target_machine uuid not null references public.sf_machines on delete cascade,
  sender_machine uuid references public.sf_machines on delete cascade,
  sender_browser uuid references public.sf_browsers on delete cascade,
  body text not null,
  sig text not null,
  -- queued, done, rejected, failed, expired.
  status text not null default 'queued',
  -- Encrypted and signed by the target.
  result text,
  result_sig text,
  -- A teammate's command (sf_team_command): who sent it, and in the clear, its kind and session.
  sender_owner uuid references auth.users on delete cascade,
  kind text,
  session_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint sf_commands_one_sender check (num_nonnulls(sender_machine, sender_browser) = 1)
);
create index if not exists sf_commands_inbox on public.sf_commands (owner_id, target_machine, status);

-- Recent events of sessions a daemon hosts (text, tool calls, approvals asked
-- for, turns finished), encrypted and signed by the hosting machine.
create table if not exists public.sf_live (
  id uuid primary key,
  seq bigint generated always as identity,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  session_id text not null,
  machine_id uuid not null references public.sf_machines on delete cascade,
  body text not null,
  sig text not null,
  -- A copy sealed for a teammate's machine (who sent to or watches the session).
  reader uuid references auth.users on delete cascade,
  reader_machine uuid references public.sf_machines on delete cascade,
  created_at timestamptz not null default now()
);
create index if not exists sf_live_session on public.sf_live (owner_id, session_id, seq);

-- One request for an inbox, with the same per-session limit and reader as sf_live.
create or replace function public.sf_recent_live(sessions text[], machine uuid) returns setof public.sf_live
language sql stable security invoker set search_path = '' as $$
  select e.* from unnest(sessions) s(id) cross join lateral (
    select * from public.sf_live l where l.session_id = s.id and l.owner_id = (select auth.uid())
      and (l.reader is null or l.reader_machine = machine)
    order by l.seq desc limit 30
  ) e order by e.seq
$$;
revoke execute on function public.sf_recent_live(text[], uuid) from public, anon;
grant execute on function public.sf_recent_live(text[], uuid) to authenticated;

-- The conversation itself ("p1." JSON): what you typed (even seq) and the
-- agent's final reply to it (the odd seq after it). This is what search looks
-- through; the steps in between are in sf_steps.
create table if not exists public.sf_messages (
  session_id text not null references public.sf_sessions on delete cascade,
  seq integer not null,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  body text not null,
  primary key (session_id, seq)
);

-- A rewrite may remove any reply, even in the middle. Keep unchanged
-- rows (and their vectors) while replacing the complete set atomically.
create or replace function public.sf_replace_messages(sessions text[], items jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  delete from public.sf_messages m where m.session_id = any(sessions) and not exists (
    select from jsonb_to_recordset(items) as i(session_id text, seq integer)
    where i.session_id = m.session_id and i.seq = m.seq);
  insert into public.sf_messages as m(session_id, seq, body)
    select i.session_id, i.seq, i.body from jsonb_to_recordset(items) as i(session_id text, seq integer, body text)
    where i.session_id = any(sessions)
    on conflict (session_id, seq) do update set body = excluded.body where m.body is distinct from excluded.body;
end $$;
revoke execute on function public.sf_replace_messages(text[], jsonb) from public, anon;
grant execute on function public.sf_replace_messages(text[], jsonb) to authenticated;

-- The rest of what the agent's console shows ("p1." JSON, a list of steps): its
-- text on the way, commands, edits and shortened output (cli/native/src/steps.rs).
-- One row per turn, more for a long one; seq is the transcript line of its first
-- step, turn the message it answers (sf_messages seq / 2). Kept apart so
-- that search, embeddings and the latest messages stay small.
create table if not exists public.sf_steps (
  session_id text not null references public.sf_sessions on delete cascade,
  seq integer not null,
  turn integer not null,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  body text not null,
  primary key (session_id, seq)
);

-- Documents a session wrote (specs, reports, notes; text types only, up to
-- 1 MB each), for sf files. One row per file and session; the text itself,
-- redacted and compressed ("c0."), is in Storage at
-- <user id>/<session id>/files/<name>, named by its content.
create table if not exists public.sf_files (
  id text primary key,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  session_id text not null references public.sf_sessions on delete cascade,
  machine_id uuid not null references public.sf_machines on delete cascade,
  -- Relative to the session's folder, from ~, or absolute.
  path text not null,
  name text not null,
  size_bytes bigint not null default 0,
  updated_at timestamptz not null default now(),
  -- Part of paths too, like a session's id.
  constraint sf_files_name_safe check (name ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*$')
);
create index if not exists sf_files_of_session on public.sf_files (session_id);
create index if not exists sf_files_updated on public.sf_files (owner_id, updated_at desc);

-- Every policy is made again below, so all of sf's go first: Postgres adds them up with "or",
-- and one that isn't in this file would widen the rest. The restrictive ones only narrow, and
-- are replaced where they are made.
do $$
declare p record;
begin
  for p in select tablename, policyname from pg_policies
    where schemaname = 'public' and tablename like 'sf\_%' and policyname like 'sf\_%' and permissive = 'PERMISSIVE' loop
    execute format('drop policy %I on public.%I', p.policyname, p.tablename);
  end loop;
end $$;

do $$
declare t text;
begin
  foreach t in array array['sf_keyring', 'sf_machines', 'sf_browsers', 'sf_sessions', 'sf_messages', 'sf_steps', 'sf_commands', 'sf_live', 'sf_files'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

-- A sign-in that was ended stops at once. Supabase's API asks only whether an access token is
-- signed and not expired, and it stays both for up to an hour after sf trust rm, sf logout
-- or a deleted token ended its session. Every token names its session, and Auth deletes the
-- session's row when it ends, so the policies ask for the row: sf_signed_in on every table
-- (below, after the last of them is made), and the files and the Realtime channels with theirs.
-- Asked as a subquery, it is looked up once per statement.
create or replace function public.sf_session_live() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from auth.sessions s
    where s.id = nullif((select auth.jwt()) ->> 'session_id', '')::uuid and s.user_id = (select auth.uid()))
$$;
revoke execute on function public.sf_session_live() from public, anon;
grant execute on function public.sf_session_live() to authenticated;
-- A security definer function runs without the policies, so one that reads or writes for its caller asks itself.
create or replace function public.sf_check_signin() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not public.sf_session_live() then
    raise exception 'sf_denied: this sign-in was ended; run sf login' using errcode = '42501';
  end if;
end $$;
revoke execute on function public.sf_check_signin() from public, anon, authenticated;

-- The keyring can be read, created and updated, never deleted through the API,
-- and the wrapped key is always there. Otherwise a stolen Supabase login could
-- empty it, and machines that sign in afterwards would have no key for remote control.
create policy sf_read on public.sf_keyring for select to authenticated using (owner_id = (select auth.uid()));
create policy sf_add on public.sf_keyring for insert to authenticated with check (owner_id = (select auth.uid()));
create policy sf_change on public.sf_keyring for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));

-- One of your machines, not revoked: what a new row needs.
create or replace function public.sf_machine_ok(m uuid) returns boolean
language sql stable security invoker as $$
  select exists (select 1 from public.sf_machines where id = m and revoked_at is null and owner_id = (select auth.uid()))
$$;
create or replace function public.sf_session_writable(s text) returns boolean
language sql stable security invoker as $$
  select exists (
    select 1 from public.sf_sessions ss
    where ss.id = s and ss.owner_id = (select auth.uid()) and public.sf_machine_ok(ss.machine_id))
$$;

-- Writes: your own rows. A new row needs a machine of yours that isn't revoked: its own for a
-- session, a live event or a file, its session's for a message, a step or a file. A row that is
-- there can be changed and deleted whatever became of its machine, so a revoked machine's
-- sessions are still trashed, restored and pruned (sf rm, sf restore, sf sync prune); changed,
-- it still belongs to a machine and a session of yours. None of this can tell which machine
-- is asking. What keeps a revoked one out is its sign-in, which sf trust rm ends
-- (sf_session_live). Each command has its own policy, never one "for all": Postgres would add
-- that to the read policy (sf_read, in "Teams" below) with an "or", and then read everyone's
-- rows to find yours.
--
-- For messages and steps, the session and its machine are looked up by id for each row, in
-- the policy itself: a function call per row would time out on large sessions, and a list of
-- all the person's sessions would make every write slower as they grow. It names the owner:
-- what the caller can read includes team members' sessions, and nobody writes into those.
do $$
declare
  mine constant text := 'owner_id = (select auth.uid())';
  here constant text := mine || ' and public.sf_machine_ok(machine_id)';
  said constant text := mine || ' and exists (select 1 from public.sf_sessions s join public.sf_machines m on m.id = s.machine_id where s.id = session_id and m.revoked_at is null and s.owner_id = (select auth.uid()))';
  -- The same two for a row that is changed: its machine may be revoked by now.
  there constant text := mine || ' and exists (select 1 from public.sf_machines m where m.id = machine_id and m.owner_id = (select auth.uid()))';
  told constant text := mine || ' and exists (select 1 from public.sf_sessions s where s.id = session_id and s.owner_id = (select auth.uid()))';
  w text[];
begin
  -- Table, what a new row must be, and what a changed one must still be.
  foreach w slice 1 in array array[
    ['sf_machines', mine, mine],
    ['sf_sessions', here, there],
    ['sf_messages', said, told],
    ['sf_steps', said, told],
    ['sf_live', here, here], -- never changed (below)
    -- A session has few files, so a check per row is cheap.
    ['sf_files', here || ' and public.sf_session_writable(session_id)', there || ' and ' || told]] loop
    execute format('create policy sf_insert on public.%I for insert to authenticated with check (%s)', w[1], w[2]);
    execute format('create policy sf_update on public.%I for update to authenticated using (%s) with check (%s)', w[1], mine, w[3]);
    execute format('create policy sf_delete on public.%I for delete to authenticated using (%s)', w[1], mine);
  end loop;
end $$;
-- Changing one could make it a copy for someone in no team of yours, which sf_reader refuses for a new one.
drop policy sf_update on public.sf_live;
-- A revoked machine's row stays. Deleted, anyone with the login could put the same row back,
-- not revoked: its key and the tag that vouches for it are there to read.
drop policy sf_delete on public.sf_machines;
create policy sf_delete on public.sf_machines for delete to authenticated
  using (owner_id = (select auth.uid()) and revoked_at is null);

-- Team members don't get the steps: what a command printed
-- needs sf:ReadTranscript and is logged, which only sf-api does (sf_team_read).
create policy sf_read on public.sf_steps for select to authenticated using (owner_id = (select auth.uid()));


-- Transcript files: compressed ("c0."), at <user id>/<session id>/<file>
-- (and the documents a session wrote, under <session id>/files/)
-- in a private bucket. Only the owner can reach them, and only while signed in.
-- A new file needs a session of a machine that isn't revoked; any of them can be
-- deleted, so sf sync prune takes away a revoked machine's too. There is no
-- update: files are never overwritten.
insert into storage.buckets (id, name, public) values ('sf-traces', 'sf-traces', false)
  on conflict (id) do update set public = false;

drop policy if exists sf_traces_private on storage.objects;
drop policy if exists sf_traces_signed_in on storage.objects;
drop policy if exists sf_traces_read on storage.objects;
drop policy if exists sf_traces_add on storage.objects;
drop policy if exists sf_traces_delete on storage.objects;
-- Policies add up with "or", so one made for another app in the same project
-- ("anyone may read") would open these files too. A restrictive one can't be
-- widened: whatever else is allowed, only the owner reaches this bucket, and
-- not with a sign-in that was ended (sf_session_live).
create policy sf_traces_private on storage.objects as restrictive for all to public
  using (bucket_id is distinct from 'sf-traces' or (storage.foldername(name))[1] = (select auth.uid())::text);
create policy sf_traces_signed_in on storage.objects as restrictive for all to authenticated
  using (bucket_id is distinct from 'sf-traces' or (select public.sf_session_live()));
create policy sf_traces_read on storage.objects for select to authenticated
  using (bucket_id = 'sf-traces' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy sf_traces_add on storage.objects for insert to authenticated
  with check (bucket_id = 'sf-traces' and (storage.foldername(name))[1] = (select auth.uid())::text
    and public.sf_session_writable((storage.foldername(name))[2]));
create policy sf_traces_delete on storage.objects for delete to authenticated
  using (bucket_id = 'sf-traces' and (storage.foldername(name))[1] = (select auth.uid())::text);

-- A person sees the browsers they let in, and none that was removed: whatever reads
-- this table finds a removed browser gone, also an sf that doesn't ask about
-- removed_at. A sign-in may only read here, so rows change only through functions:
-- app_browser_claim adds one, app_browser_remove and sf_unvouch mark one removed.
create policy sf_read on public.sf_browsers for select to authenticated
  using (owner_id = (select auth.uid()) and removed_at is null);

-- Removing is the only change to a browser's row, and it is final.
create or replace function public.sf_keep_browser() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.id, new.owner_id, new.name, new.created_at, new.machine_id, new.sig)
      is distinct from (old.id, old.owner_id, old.name, old.created_at, old.machine_id, old.sig)
    or (old.removed_at is not null and new.removed_at is distinct from old.removed_at) then
    raise exception 'a browser can only be removed, and stays removed';
  end if;
  return new;
end $$;
drop trigger if exists sf_keep_browser on public.sf_browsers;
create trigger sf_keep_browser before update on public.sf_browsers
  for each row execute function public.sf_keep_browser();

-- A browser is let in on the word of one machine, signed with that machine's device
-- key. Once the machine is revoked, or has another key, nothing vouches for the
-- browser any more: it is removed too, and the web app asks for a new code there.
create or replace function public.sf_unvouch() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.sf_browsers set removed_at = now()
    where owner_id = new.owner_id and machine_id = new.id and removed_at is null;
  return null;
end $$;
drop trigger if exists sf_unvouch on public.sf_machines;
create trigger sf_unvouch after update of revoked_at, device_key on public.sf_machines
  for each row when ((old.revoked_at is null and new.revoked_at is not null) or new.device_key is distinct from old.device_key)
  execute function public.sf_unvouch();
revoke execute on function public.sf_keep_browser(), public.sf_unvouch() from public, anon, authenticated;

-- Only a machine that isn't revoked, or a browser one of them let in, can send a
-- command; only such a machine writes live events.
create policy sf_read on public.sf_commands for select to authenticated using (owner_id = (select auth.uid()));
-- To your own machines; a teammate's goes through sf_team_command.
create policy sf_send on public.sf_commands for insert to authenticated
  with check (owner_id = (select auth.uid())
    and (public.sf_machine_ok(sender_machine)
      or sender_browser in (select b.id from public.sf_browsers b where b.owner_id = (select auth.uid()) and b.removed_at is null))
    and target_machine in (select m.id from public.sf_machines m where m.owner_id = (select auth.uid())));
create policy sf_change on public.sf_commands for update to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()) and public.sf_machine_ok(target_machine));
create policy sf_drop on public.sf_commands for delete to authenticated using (owner_id = (select auth.uid()));

create policy sf_read on public.sf_live for select to authenticated using (owner_id = (select auth.uid()));

-- Revoking is final: a machine that signs in again is a new one, with a new id and new keys.
-- Nothing of a revoked row changes any more but its team settings (which sf_machine_guard keeps
-- to sf's own functions), the API can't delete it (sf_delete, above), and no other row takes its key.
create or replace function public.sf_keep_revoked() returns trigger
language plpgsql security definer set search_path = '' as $$
declare team constant text[] := array['team_id', 'team_commands', 'team_start'];
begin
  if tg_op = 'UPDATE' and old.revoked_at is not null and (to_jsonb(new) - team) is distinct from (to_jsonb(old) - team) then
    raise exception 'machine is revoked';
  end if;
  if new.device_key is not null and (tg_op = 'INSERT' or new.device_key is distinct from old.device_key) and exists (
    select 1 from public.sf_machines m
    where m.owner_id = new.owner_id and m.device_key = new.device_key and m.revoked_at is not null and m.id <> new.id) then
    raise exception 'that key is a revoked machine''s; run sf logout, then sf login, which makes new keys';
  end if;
  return new;
end $$;
drop trigger if exists sf_keep_revoked on public.sf_machines;
create trigger sf_keep_revoked before insert or update on public.sf_machines
  for each row execute function public.sf_keep_revoked();

-- Only signed-in users call these; Supabase grants every new function to anon too.
revoke execute on function public.sf_machine_ok(uuid) from public, anon;
revoke execute on function public.sf_session_writable(text) from public, anon;
grant execute on function public.sf_machine_ok(uuid), public.sf_session_writable(text) to authenticated;
revoke execute on function public.sf_guard_signup() from public, anon, authenticated;
revoke execute on function public.sf_keep_revoked() from public, anon, authenticated;

-- What tells of a change, for the triggers below and the web app's: each of `notices` is { to, topic, event, payload }, with
-- `to` the people who may listen to the topic. It goes through Realtime, which asks the policies who may and needs no `to`.
-- A project whose live updates are served elsewhere has a sf_private.tell of its own, and sf_private.live for
-- where that is (sf_api_live): what it says true to goes that way alone.
create or replace function public.sf_tell(notices jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare told boolean;
begin
  if to_regprocedure('sf_private.tell(jsonb)') is not null then
    execute 'select sf_private.tell($1)' into told using notices;
  end if;
  if told is not true then
    perform realtime.send(n -> 'payload', n ->> 'event', n ->> 'topic', true) from jsonb_array_elements(notices) n;
  end if;
exception when others then
  null; -- never let a notice stop the write it tells of
end $$;
revoke execute on function public.sf_tell(jsonb) from public, anon, authenticated;

-- Realtime: while a session open in a terminal can get messages, its machine
-- waits on the private channel sf:<machine id> (cli/native/src/listen.rs)
-- instead of looking once a minute. A new command sends an empty nudge there;
-- the machine then reads the command itself, so nothing but the fact that
-- one arrived goes through Realtime. Only the owner of a machine that isn't
-- revoked can join its channel, and only with a sign-in that wasn't ended.
-- Realtime asks when a channel is joined and with each new token, so one
-- joined before the sign-in ended goes on until its token runs out, an hour
-- at most. On a project without Realtime the nudge is skipped and machines
-- keep looking once a minute.
create or replace function public.sf_command_nudge() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.sf_tell(jsonb_build_array(jsonb_build_object('to', jsonb_build_array(new.owner_id), 'topic', 'sf:' || new.target_machine, 'event', 'command', 'payload', '{}'::jsonb)));
  return null;
end $$;
drop trigger if exists sf_command_nudge on public.sf_commands;
create trigger sf_command_nudge after insert on public.sf_commands
  for each row execute function public.sf_command_nudge();
revoke execute on function public.sf_command_nudge() from public, anon, authenticated;

-- Replies: whoever waits for one (sf replies --wait) joins sf-replies:<user
-- id>. A new live event, or a command's answer, sends a nudge there with the
-- id it is about, which is already readable in its table, so again no content
-- goes through Realtime. The waiting sf reads the rows itself. It goes to
-- whoever reads the row: the reader of a sealed copy, and the sender of a
-- teammate's command, too.
create or replace function public.sf_reply_nudge() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'sf_live' then
    perform public.sf_tell((select jsonb_build_array(jsonb_build_object('to', jsonb_build_array(r), 'topic', 'sf-replies:' || r, 'event', 'live', 'payload', jsonb_build_object('session', new.session_id)))
      from coalesce(new.reader, new.owner_id) r));
  elsif new.status is distinct from old.status then
    perform public.sf_tell((select jsonb_agg(jsonb_build_object('to', jsonb_build_array(r), 'topic', 'sf-replies:' || r, 'event', 'result', 'payload', jsonb_build_object('command', new.id)))
      from unnest(array[new.owner_id, new.sender_owner]) r where r is not null));
  end if;
  return null;
end $$;
drop trigger if exists sf_reply_nudge on public.sf_live;
create trigger sf_reply_nudge after insert on public.sf_live
  for each row execute function public.sf_reply_nudge();
drop trigger if exists sf_reply_nudge on public.sf_commands;
create trigger sf_reply_nudge after update of status on public.sf_commands
  for each row execute function public.sf_reply_nudge();
revoke execute on function public.sf_reply_nudge() from public, anon, authenticated;

do $$
begin
  if to_regclass('realtime.messages') is not null then
    execute 'drop policy if exists sf_listen on realtime.messages';
    execute $p$
      create policy sf_listen on realtime.messages for select to authenticated using (
        realtime.messages.extension = 'broadcast'
        and (select public.sf_session_live())
        and ((select realtime.topic()) = 'sf-replies:' || (select auth.uid())::text
          or (select realtime.topic()) in (
            select 'sf:' || m.id::text from public.sf_machines m
            where m.owner_id = (select auth.uid()) and m.revoked_at is null)))
    $p$;
    -- sf attach's real screen (cli/src/remote/screen.ts): both ends send and read on
    -- sf-screen:<user>:<channel>, their own user's only. What goes there is
    -- encrypted with a key only the signed command carried, and never stored.
    execute 'drop policy if exists sf_screen_read on realtime.messages';
    execute 'drop policy if exists sf_screen_send on realtime.messages';
    execute $p$
      create policy sf_screen_read on realtime.messages for select to authenticated using (
        realtime.messages.extension = 'broadcast'
        and (select public.sf_session_live())
        and starts_with((select realtime.topic()), 'sf-screen:' || (select auth.uid())::text || ':'))
    $p$;
    execute $p$
      create policy sf_screen_send on realtime.messages for insert to authenticated with check (
        realtime.messages.extension = 'broadcast'
        and (select public.sf_session_live())
        and starts_with((select realtime.topic()), 'sf-screen:' || (select auth.uid())::text || ':'))
    $p$;
  end if;
end $$;

-- Search. Session content is stored readable ("p1." JSON), so Postgres can
-- index it: a full-text index for keywords, and vectors from Supabase's
-- built-in gte-small model (the sf-embed Edge Function, which fills them in
-- for messages that have none) for meaning. sf_hybrid_search merges the two
-- with reciprocal rank fusion (below, after the team and token rules it applies).
create extension if not exists vector with schema extensions;

-- A record's JSON. jsonb refuses two escapes that JSON allows and sf can
-- write: \u0000 (a null character pasted from binary or terminal output) and
-- an unpaired surrogate (half an emoji). Either would make the generated
-- columns below reject the row, and stop its session syncing. Both become a
-- space for search; sf's writers never escape a whole emoji, so no real one
-- is touched, and the stored record stays exactly as uploaded.
create or replace function public.sf_json(record text) returns jsonb
language sql immutable parallel safe set search_path = '' as $$
  select regexp_replace(substr(record, 4), '\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\\u0020', 'g')::jsonb
$$;
create or replace function public.sf_text(body text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select case when body like 'p1.%' then public.sf_json(body) ->> 'text' end
$$;
create or replace function public.sf_title(meta text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select case when meta like 'p1.%' then concat_ws(' ', public.sf_json(meta) ->> 'title', public.sf_json(meta) ->> 'cwd', public.sf_json(meta) ->> 'gitBranch') end
$$;
-- Added here because they use the functions above.
alter table public.sf_messages add column if not exists fts tsvector
  generated always as (to_tsvector('english'::regconfig, coalesce(public.sf_text(body), ''))) stored;
alter table public.sf_sessions add column if not exists fts tsvector
  generated always as (to_tsvector('english'::regconfig, coalesce(public.sf_title(meta), ''))) stored;
-- halfvec: half the size of vector at no loss that matters for ranking.
alter table public.sf_messages add column if not exists embedding extensions.halfvec(384);
-- The owner is part of the text index: a common word would otherwise find everyone's messages first.
create extension if not exists btree_gin with schema extensions;
create index if not exists sf_messages_owner_fts on public.sf_messages using gin (owner_id, fts);
create index if not exists sf_messages_owner on public.sf_messages (owner_id) where embedding is not null;
create index if not exists sf_sessions_fts on public.sf_sessions using gin (fts);
create index if not exists sf_messages_unembedded on public.sf_messages (owner_id) where embedding is null;

-- A message whose text changes (a turn's final reply replaces the one before)
-- needs a new vector. One sent again as it was (new redaction rules upload every
-- session once more) isn't written at all: a new copy of the row would go into
-- the text index again, and slow every other request down.
create or replace function public.sf_stale_embedding() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.body is distinct from old.body then
    new.embedding := null;
  elsif new.session_id = old.session_id and new.seq = old.seq and new.owner_id = old.owner_id
    and new.embedding::text is not distinct from old.embedding::text then
    return null;
  end if;
  return new;
end $$;
drop trigger if exists sf_stale_embedding on public.sf_messages;
create trigger sf_stale_embedding before update on public.sf_messages
  for each row execute function public.sf_stale_embedding();

-- A message longer than its first 1,200 characters, which its own vector
-- covers, gets more parts, 1,200 characters each and overlapping by 100, each
-- with its own vector in sf_chunks; a message then ranks by its best part.
create table if not exists public.sf_chunks (
  session_id text not null,
  seq integer not null,
  part integer not null,
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  embedding extensions.halfvec(384),
  primary key (session_id, seq, part),
  foreign key (session_id, seq) references public.sf_messages on delete cascade
);
create index if not exists sf_chunks_owner on public.sf_chunks (owner_id) where embedding is not null;
create index if not exists sf_chunks_unembedded on public.sf_chunks (owner_id) where embedding is null;
alter table public.sf_chunks enable row level security;
-- Only read through the API: the trigger below makes the rows, and sf-embed fills them.
revoke all on public.sf_chunks from anon;

-- Part 0 is the start of the message; part k > 0 starts 1,100 characters
-- after the one before it.
create or replace function public.sf_part_text(t text, part integer) returns text
language sql immutable parallel safe set search_path = '' as $$
  select case when part = 0 then left(t, 1200) else substr(t, 1101 + (part - 1) * 1100, 1200) end
$$;
create or replace function public.sf_part_count(t text) returns integer
language sql immutable parallel safe set search_path = '' as $$
  select greatest(0, ceil((coalesce(length(t), 0) - 1200) / 1100.0))::integer
$$;

-- A message's parts follow its text: new text, new parts (without vectors).
create or replace function public.sf_make_chunks() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.body is not distinct from old.body then
    return null;
  end if;
  delete from public.sf_chunks c where c.session_id = new.session_id and c.seq = new.seq;
  if new.body like 'p1.%' then
    insert into public.sf_chunks (session_id, seq, part, owner_id)
    select new.session_id, new.seq, p, new.owner_id
    from generate_series(1, public.sf_part_count(public.sf_text(new.body))) p;
  end if;
  return null;
end $$;
drop trigger if exists sf_make_chunks on public.sf_messages;
create trigger sf_make_chunks after insert or update on public.sf_messages
  for each row execute function public.sf_make_chunks();

-- Stores vectors, for the automatic job only (sf_auto_set_embeddings).
-- The revision covers the parent body for both whole-message and part jobs.
-- items: [{"revision": md5(body), "s": session id, "q": seq, "p": part (0 or left out: the message), "e": [384 numbers]}]
create or replace function public.sf_set_embeddings(items jsonb) returns integer
language sql volatile security invoker set search_path = '' as $$
  with i as (
    select x ->> 's' as s, (x ->> 'q')::integer as q, coalesce((x ->> 'p')::integer, 0) as p,
      x ->> 'revision' as revision, (x ->> 'e')::extensions.halfvec(384) as e
    from jsonb_array_elements(items) x),
  a as (
    update public.sf_messages m set embedding = i.e from i
    where i.p = 0 and m.session_id = i.s and m.seq = i.q and md5(m.body) = i.revision
    returning 1),
  b as (
    update public.sf_chunks c set embedding = i.e from i join public.sf_messages m
      on m.session_id = i.s and m.seq = i.q and md5(m.body) = i.revision
    where i.p > 0 and c.session_id = i.s and c.seq = i.q and c.part = i.p
    returning 1)
  select ((select count(*) from a) + (select count(*) from b))::integer
$$;

revoke execute on function public.sf_set_embeddings(jsonb) from public, anon, authenticated;
revoke execute on function public.sf_stale_embedding() from public, anon, authenticated;
revoke execute on function public.sf_make_chunks() from public, anon, authenticated;

-- Old remote-control rows are cleared here, once an hour, instead of by every
-- machine's daemon: live events after a day, finished
-- commands after a week. Queued ones stay for a machine that is off, as long as
-- it would still take them: none runs after a day (EXPIRY_MS in
-- cli/src/remote/protocol.ts; the hour more is for the clocks), and one for a
-- teammate's machine that never comes back would count against its sender for
-- good (the 100 in sf_team_command).
create extension if not exists pg_cron;
create or replace function public.sf_prune_remote() returns void language sql security definer set search_path = '' as $$
  delete from public.sf_live where created_at < now() - interval '1 day';
  delete from public.sf_commands where status <> 'queued' and updated_at < now() - interval '7 days';
  delete from public.sf_commands where status = 'queued' and created_at < now() - interval '25 hours';
$$;
revoke execute on function public.sf_prune_remote() from public, anon, authenticated;
-- A named cron.schedule updates that job in place (pg_cron 1.3+), so running
-- this again keeps one job, with the same id and run history.
select cron.schedule('sf-prune-remote', '17 * * * *', 'select public.sf_prune_remote()');

-- Pairing: `sf trust machine` on a machine that is set up makes a one-time
-- code, and `sf login` on a new machine takes it instead of an emailed one.
-- The code is XXXX-XXXX-XXXX, and no character of it reaches Supabase. On the
-- machines the whole code goes through scrypt (PBKDF2 for a browser's code, which
-- is what a browser has) into three values that say nothing about each other.
-- One names the row (`id`). One proves the code (`auth`, stored here only as
-- its SHA-256). One wraps the content key (`wrapped_key`), so the new machine
-- needs no recovery code either. None gives the code back, so whoever reads this
-- table has all of the code's 60 bits left to guess.
-- Nobody reads this table through the API, not even its owner: a stolen
-- Supabase login must not get a wrapped key to guess at. Rows are made by
-- sf_pair_create (signed-in owner, machine not revoked, 3 open at most) and
-- spent by sf_pair_claim, which only the sf-pair Edge Function can call: one
-- use, within 10 minutes. A code with one character wrong names no row at all,
-- so there are no wrong tries to count, and nothing for a guess to use up.
-- A code for a browser (`sf trust browser`) is the same but for what it
-- carries: `browser` is set, with the machine's signature that lets it in
-- (browser_sig), wrapped_key is that browser's own key, and only the owner, signed
-- in already, spends it (app_browser_claim). It signs nobody in.
-- A code from the web app (app_pair_create) signs a machine in the same way, but
-- brings no key, since the web app has none: wrapped_key and machine_id are null, and
-- the machine asks for the recovery code. It lasts no longer than the sign-in that made it
-- (session_id), so ending that one ends the code too.
-- A code from the setup is for an email and has no owner yet: whoever sets the project up is the
-- database's owner, and nobody else can write such a row. sf-pair makes the account.
create table if not exists public.sf_pairings (
  id text primary key,
  owner_id uuid references auth.users on delete cascade,
  auth_hash text not null,
  wrapped_key text,
  machine_id uuid references public.sf_machines on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  browser uuid,
  browser_sig text,
  session_id uuid,
  email text
);
alter table public.sf_pairings alter column wrapped_key drop not null, alter column machine_id drop not null, alter column owner_id drop not null;
alter table public.sf_pairings add column if not exists session_id uuid, add column if not exists email text;
alter table public.sf_pairings drop constraint if exists sf_pairings_whose, add constraint sf_pairings_whose check (owner_id is not null or email is not null);
alter table public.sf_pairings enable row level security;
-- No policies.
revoke all on public.sf_pairings from anon, authenticated;

create or replace function public.sf_pair_create(p_id text, p_auth_hash text, p_wrapped_key text, p_machine uuid,
  p_browser uuid default null, p_browser_sig text default null)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  until timestamptz := now() + interval '10 minutes';
begin
  perform public.sf_check_signin();
  -- Nor a token with a scope: its code would sign a machine in without one.
  if public.sf_token_scope() is not null then raise exception 'not signed in'; end if;
  if (p_id ~ '^[0-9a-f]{32}$' and p_auth_hash ~ '^[0-9a-f]{64}$' and length(p_wrapped_key) between 1 and 200
    and case when p_browser is null then p_browser_sig is null else p_browser_sig ~ '^[A-Za-z0-9+/]{86}==$' end) is not true then
    raise exception 'not a pairing code (another version of sf made it; run sf upgrade)';
  end if;
  if not exists (select 1 from public.sf_machines where id = p_machine and owner_id = me and revoked_at is null) then
    raise exception 'machine is revoked or unknown';
  end if;
  delete from public.sf_pairings where expires_at < now();
  if (select count(*) from public.sf_pairings where owner_id = me) >= 3 then
    raise exception 'three pairing codes are already open; wait 10 minutes or use one';
  end if;
  insert into public.sf_pairings (id, owner_id, auth_hash, wrapped_key, machine_id, browser, browser_sig, expires_at)
    values (p_id, me, p_auth_hash, p_wrapped_key, p_machine, p_browser, p_browser_sig, until);
  return until;
end $$;

-- Takes the code's `auth` (not its hash) and spends the row; nothing for a wrong,
-- used or old code, one of the other kind, or one whose machine was revoked or whose
-- sign-in was ended since.
-- `p_owner`: a browser's code, which must be theirs.
create or replace function public.sf_pair_spend(p_id text, p_auth text, p_owner uuid default null)
returns setof public.sf_pairings language sql security definer set search_path = '' as $$
  delete from public.sf_pairings p
  where p.id = p_id and p.auth_hash = encode(sha256(convert_to(coalesce(p_auth, ''), 'UTF8')), 'hex') and p.expires_at > now()
    and case when p.email is not null then true
      when p.machine_id is null then exists (select 1 from auth.sessions s where s.id = p.session_id and s.user_id = p.owner_id)
      else exists (select 1 from public.sf_machines m where m.id = p.machine_id and m.revoked_at is null) end
    and case when p_owner is null then p.browser is null else p.browser is not null and p.owner_id = p_owner end
  returning p.*
$$;

-- A new machine's code: whose it is (the owner, or the email it was made for), and the content key wrapped,
-- if a machine made it. Service role only. Dropped first, since what it returns has changed.
drop function if exists public.sf_pair_claim(text, text);
create function public.sf_pair_claim(p_id text, p_auth text)
returns table (owner_id uuid, wrapped_key text, machine_id uuid, email text) language sql security definer set search_path = '' as $$
  select r.owner_id, r.wrapped_key, r.machine_id, r.email from public.sf_pair_spend(p_id, p_auth) r
$$;

-- A code nobody used goes within the hour, with what it wraps, and not only when the next one is made.
create or replace function public.sf_prune_pairings() returns void language sql security definer set search_path = '' as $$
  delete from public.sf_pairings where expires_at < now();
$$;
select cron.schedule('sf-prune-pairings', '47 * * * *', 'select public.sf_prune_pairings()');

revoke execute on function public.sf_pair_spend(text, text, uuid), public.sf_prune_pairings() from public, anon, authenticated;
revoke execute on function public.sf_pair_create(text, text, text, uuid, uuid, text) from public, anon;
grant execute on function public.sf_pair_create(text, text, text, uuid, uuid, text) to authenticated;
revoke execute on function public.sf_pair_claim(text, text) from public, anon, authenticated;
grant execute on function public.sf_pair_claim(text, text) to service_role;

-- Long-lived tokens for the API and MCP (sf trust), for agents on machines
-- without sf. Each token is a Supabase session of its own, kept here by its
-- refresh token, so a request with it runs as you, under row-level security,
-- like any other. The token itself is never stored, only its SHA-256. The
-- owner can list and delete rows (delete is revoke: with the row go the only
-- copies of that session's tokens); only the service role, in the sf-api
-- function, can make one or read the session columns.
create table if not exists public.sf_tokens (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users on delete cascade,
  name text not null,
  token_hash text not null unique,
  refresh_token text not null,
  access_token text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  -- sf trust token --project/--action: the token's own Supabase session (its session_id claim) and what it may read.
  session_id uuid,
  scope jsonb,
  -- For an app that a machine let in: its row in sf_browsers, and its key there, locked with the token.
  app uuid references public.sf_browsers on delete cascade,
  app_key text
);
alter table public.sf_tokens add column if not exists app uuid references public.sf_browsers on delete cascade, add column if not exists app_key text;
alter table public.sf_tokens enable row level security;
create policy sf_read on public.sf_tokens for select to authenticated using (owner_id = (select auth.uid()));
create policy sf_revoke on public.sf_tokens for delete to authenticated using (owner_id = (select auth.uid()));
revoke all on public.sf_tokens from anon, authenticated;
grant select (id, name, created_at, last_used_at, app), delete on public.sf_tokens to authenticated;
-- Said here, since a new Supabase project gives the service role nothing of a new table by itself.
grant select, insert, update, delete on public.sf_tokens to service_role;

-- An app goes with its token: once that is revoked, its machine takes nothing from it any more.
create or replace function public.sf_token_gone() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.sf_browsers set removed_at = now() where id = old.app and removed_at is null;
  return null;
end $$;
drop trigger if exists sf_token_gone on public.sf_tokens;
create trigger sf_token_gone after delete on public.sf_tokens
  for each row when (old.app is not null) execute function public.sf_token_gone();
revoke execute on function public.sf_token_gone() from public, anon, authenticated;

-- Calls to sf-api a person made in the current minute, counted only where the
-- function has a limit (SF_CALLS_PER_MINUTE, for a project many people share).
-- One row each, no policy: the API reaches it only through sf_count_call,
-- which counts for the caller alone and says how many that makes. Unlogged, as
-- losing it in a crash only starts the minute again.
create unlogged table if not exists public.sf_calls (
  owner_id uuid primary key references auth.users on delete cascade,
  minute timestamptz not null,
  calls integer not null
);
alter table public.sf_calls enable row level security;
revoke all on public.sf_calls from anon, authenticated;
create or replace function public.sf_count_call() returns integer
language sql security definer set search_path = '' as $$
  insert into public.sf_calls as c (owner_id, minute, calls)
    select auth.uid(), date_trunc('minute', now()), 1 where public.sf_session_live()
  on conflict (owner_id) do update set minute = excluded.minute, calls = case when c.minute = excluded.minute then c.calls + 1 else 1 end
  returning calls
$$;
revoke execute on function public.sf_count_call() from public, anon;
grant execute on function public.sf_count_call() to authenticated;

-- Skills: procedures the user's agents saved to use again (sf skills, and the
-- skill tools of sf mcp), one row per name, the whole SKILL.md in body,
-- redacted like session content (on the machine, or in sf-api) and stored readable. Every
-- save keeps the version it replaces in sf_skill_versions (the last 20), so a
-- skill an agent rewrote badly can be read back. Removing one only marks it
-- (deleted_at); saving it again brings it back. A machine that isn't revoked
-- writes, and the person themselves in the web app, which names no machine
-- (skills_save in sf-api); tokens only read.
-- Sharing with a team later means a team column and a policy that reads it;
-- today a skill is its owner's.
create table if not exists public.sf_skills (
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  description text not null default '' check (length(description) <= 1024),
  body text not null check (octet_length(body) <= 262144),
  version integer not null default 1,
  machine_id uuid references public.sf_machines on delete set null,
  -- The sf session id of the session that saved it, when one did.
  session_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (owner_id, name)
);
create table if not exists public.sf_skill_versions (
  owner_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null,
  version integer not null,
  description text not null default '',
  body text not null,
  -- The machine whose save replaced this version; none for the web app.
  machine_id uuid references public.sf_machines on delete set null,
  session_id text,
  updated_at timestamptz not null,
  primary key (owner_id, name, version),
  foreign key (owner_id, name) references public.sf_skills on delete cascade
);
-- What is written names a machine of yours that isn't revoked, or none (the web app). What is there can be changed and deleted
-- whatever became of the machine that saved it: all your machines share the skills.
do $$
declare
  t text;
  mine constant text := 'owner_id = (select auth.uid())';
  here constant text := mine || ' and (machine_id is null or public.sf_machine_ok(machine_id))';
begin
  foreach t in array array['sf_skills', 'sf_skill_versions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('create policy sf_read on public.%I for select to authenticated using (owner_id = (select auth.uid()))', t);
    execute format('create policy sf_insert on public.%I for insert to authenticated with check (%s)', t, here);
    execute format('create policy sf_update on public.%I for update to authenticated using (%s) with check (%s)', t, mine, here);
    execute format('create policy sf_delete on public.%I for delete to authenticated using (%s)', t, mine);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;

-- Saves a skill in one step: keeps the old version, raises the number, and
-- brings back a removed one. With base, it refuses when the skill has moved on
-- since that version (another session saved it meanwhile). Saving the same
-- text again changes nothing. Runs as the caller, so the policies above apply.
create or replace function public.sf_skill_save(
  skill_name text, skill_description text, skill_body text, machine uuid,
  session text default null, base integer default null
) returns integer
language plpgsql security invoker set search_path = '' as $$
declare cur public.sf_skills;
begin
  select * into cur from public.sf_skills where owner_id = (select auth.uid()) and name = skill_name for update;
  if base is not null and coalesce(cur.version, 0) <> base then
    raise exception 'sf_skill_conflict: % is at version %, not %', skill_name, coalesce(cur.version, 0), base;
  end if;
  if not found then
    insert into public.sf_skills (name, description, body, machine_id, session_id)
      values (skill_name, coalesce(skill_description, ''), skill_body, machine, session);
    return 1;
  end if;
  if cur.deleted_at is null and cur.body = skill_body and cur.description = coalesce(skill_description, '') then
    return cur.version;
  end if;
  insert into public.sf_skill_versions (owner_id, name, version, description, body, machine_id, session_id, updated_at)
    values (cur.owner_id, cur.name, cur.version, cur.description, cur.body, machine, cur.session_id, cur.updated_at)
    on conflict do nothing;
  update public.sf_skills set description = coalesce(skill_description, ''), body = skill_body, version = cur.version + 1,
    machine_id = machine, session_id = session, updated_at = now(), deleted_at = null
    where owner_id = cur.owner_id and name = skill_name;
  delete from public.sf_skill_versions where owner_id = cur.owner_id and name = skill_name and version <= cur.version - 20;
  return cur.version + 1;
end $$;
revoke execute on function public.sf_skill_save(text, text, text, uuid, text, integer) from public, anon;
grant execute on function public.sf_skill_save(text, text, text, uuid, text, integer) to authenticated;

-- ============================================================================
-- Teams: AWS IAM-style access, checked only here, in Postgres.
--
-- A person on their own has no team rows and nothing below changes for them:
-- their sessions stay theirs by the owner_id policies above (Self).
--
-- A team has members (invited by email, joined when they accept), groups
-- (nested), roles (built in, or the team's own: a list of actions, and roles
-- they extend) and projects (folder and machine patterns). A session whose
-- owner is a member and whose folder or machine matches a team project
-- belongs to that team and project; every other session stays personal.
-- Grants (sf_bindings) give a role to a member or a group on the whole team,
-- one project, or one group. sf_compile turns them into sf_grants, one row
-- per (member, action, scope), so the read policies are one hashed lookup per
-- statement, never a policy evaluated per row. Every change goes through the
-- sf_permission_* functions below, which check the caller with
-- sf_authorize_for, refuse escalation and self-service, and write sf_audit
-- (hash-chained, append-only, kept a year). The team tables have no policies:
-- the API reaches them only through those functions.
-- ============================================================================

create table if not exists public.sf_teams (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  -- The role every member has on the whole team (usually Viewer; none for no base role).
  base_role text not null default 'Viewer',
  -- Managing members, roles and billing needs a second factor (aal2).
  require_mfa boolean not null default false,
  -- Only addresses at this domain can be invited, when set.
  invite_domain text,
  created_at timestamptz not null default now()
);
create table if not exists public.sf_members (
  team_id uuid not null references public.sf_teams on delete cascade,
  email text not null check (email = lower(email) and email like '%_@_%'),
  -- Set when the person accepts (sf team join); until then an invite.
  user_id uuid references auth.users on delete cascade,
  invited_by uuid references auth.users on delete set null,
  invited_at timestamptz not null default now(),
  joined_at timestamptz,
  primary key (team_id, email)
);
create unique index if not exists sf_members_user on public.sf_members (user_id, team_id);
create table if not exists public.sf_groups (
  team_id uuid not null references public.sf_teams on delete cascade,
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  parent text,
  primary key (team_id, name),
  foreign key (team_id, parent) references public.sf_groups (team_id, name)
);
create table if not exists public.sf_group_members (
  team_id uuid not null,
  group_name text not null,
  user_id uuid not null,
  primary key (team_id, group_name, user_id),
  foreign key (team_id, group_name) references public.sf_groups on delete cascade,
  foreign key (user_id, team_id) references public.sf_members (user_id, team_id) on delete cascade
);
create table if not exists public.sf_roles (
  team_id uuid not null references public.sf_teams on delete cascade,
  name text not null check (name ~ '^[a-z][a-z0-9-]{0,39}$'),
  description text not null default '' check (length(description) <= 300),
  extends text[] not null default '{}',
  actions text[] not null default '{}',
  -- IAM statements (Effect, Action, Resource, Condition): those with a
  -- Condition, a Resource, or Deny go to sf_rules; plain Allows to sf_grants.
  statements jsonb not null default '[]',
  updated_at timestamptz not null default now(),
  primary key (team_id, name)
);
create table if not exists public.sf_projects (
  team_id uuid not null references public.sf_teams on delete cascade,
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  -- Folder patterns (* and ?): without a slash or backslash they match the folder's own
  -- name, with one the whole path. Machine patterns match machine names.
  repos text[] not null default '{}',
  machines text[] not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (team_id, name),
  check (cardinality(repos) + cardinality(machines) between 1 and 20)
);
-- Sessions their owner shared one by one (sf team put session). It gives the session its place in the
-- team, as a project does (sf_place); who reads it there is up to the grants, as for every session.
create table if not exists public.sf_shares (
  session_id text primary key references public.sf_sessions on delete cascade,
  team_id uuid not null references public.sf_teams on delete cascade
);
create index if not exists sf_shares_team on public.sf_shares (team_id);
create table if not exists public.sf_bindings (
  id uuid primary key default gen_random_uuid(),
  team_id uuid not null references public.sf_teams on delete cascade,
  -- user:<email> or group:<name>
  principal text not null check (principal ~ '^(user|group):.+'),
  role text not null,
  -- team, project:<name> or group:<name>
  scope text not null check (scope = 'team' or scope ~ '^(project|group):.+'),
  granted_by uuid references auth.users on delete set null,
  created_at timestamptz not null default now(),
  -- A grant can end by itself (sf team grant --until).
  expires_at timestamptz,
  unique (team_id, principal, role, scope)
);
create table if not exists public.sf_grants (
  team_id uuid not null references public.sf_teams on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  action text not null,
  scope text not null,
  -- Where it came from: the role's name, or base.
  sid text not null,
  until timestamptz
);
create index if not exists sf_grants_lookup on public.sf_grants (user_id, action, team_id, scope);
create index if not exists sf_grants_team on public.sf_grants (team_id);
create table if not exists public.sf_audit (
  id bigint generated always as identity primary key,
  team_id uuid not null references public.sf_teams on delete cascade,
  at timestamptz not null default now(),
  actor uuid,
  action text not null,
  resource text not null,
  decision text not null,
  detail jsonb not null default '{}',
  prev text,
  hash text not null default ''
);
create index if not exists sf_audit_team on public.sf_audit (team_id, id desc);

-- Guardrails: deny-only policies over the whole team, everyone in it included
-- (sf team put policy). They can take access away, never give it.
create table if not exists public.sf_policies (
  team_id uuid not null references public.sf_teams on delete cascade,
  name text not null check (name ~ '^[a-z][a-z0-9-]{0,39}$'),
  description text not null default '' check (length(description) <= 300),
  statements jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (team_id, name)
);
create table if not exists public.sf_rules (
  team_id uuid not null references public.sf_teams on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  effect text not null check (effect in ('Allow', 'Deny')),
  action text not null,
  scope text not null,
  -- IAM Condition, with Resource folded in as sf:Resource; null for none.
  cond jsonb,
  sid text not null,
  until timestamptz
);
create index if not exists sf_rules_lookup on public.sf_rules (user_id, action, team_id);
create index if not exists sf_rules_team on public.sf_rules (team_id);

do $$
declare t text;
begin
  foreach t in array array['sf_teams', 'sf_members', 'sf_groups', 'sf_group_members', 'sf_roles', 'sf_projects', 'sf_bindings', 'sf_grants', 'sf_audit',
    'sf_policies', 'sf_rules', 'sf_shares'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

alter table public.sf_sessions add column if not exists team_id uuid references public.sf_teams on delete set null;
alter table public.sf_sessions add column if not exists project text;
create index if not exists sf_sessions_team on public.sf_sessions (team_id, project) where team_id is not null;

-- A team-owned machine: every session on it is that team's. Like
-- team_commands and team_start, changed only through sf team
-- (sf_machine_guard). Added here because sf_teams comes after sf_machines.
alter table public.sf_machines add column if not exists team_id uuid references public.sf_teams on delete set null;

-- Every action sf knows. Roles may name them, or end one in * (sf:Read*, sf:*).
-- Each is asked for somewhere: one that nothing checks would read as a rule and be none.
create or replace function public.sf_actions() returns text[]
language sql immutable parallel safe set search_path = '' as $$
  select array['sf:ListSessions', 'sf:ReadSession', 'sf:ReadTranscript', 'sf:ReadFiles',
    'sf:SendMessage', 'sf:Approve', 'sf:StopSession', 'sf:AttachSession',
    'sf:ListMachines', 'sf:StartSession', 'sf:ManageMachine', 'sf:ReadSkill',
    'sf:ReadPermissions', 'sf:ManageMembers', 'sf:ManagePolicies', 'sf:ReadAudit', 'sf:ManageBilling']
$$;

-- The built-in roles. Self (everything you own) is the owner_id policies, not a row.
create or replace function public.sf_builtin_roles()
returns table (name text, description text, extends text[], actions text[])
language sql immutable parallel safe rows 6 set search_path = '' as $$
  values
    ('Owner', 'Everything, including billing and the team itself', '{}'::text[], array['sf:*']),
    ('Admin', 'Everything but billing', '{}', array['sf:ListSessions', 'sf:ReadSession',
      'sf:ReadTranscript', 'sf:ReadFiles', 'sf:SendMessage', 'sf:Approve', 'sf:StopSession',
      'sf:AttachSession', 'sf:ListMachines', 'sf:StartSession', 'sf:ManageMachine', 'sf:ReadSkill',
      'sf:ReadPermissions', 'sf:ManageMembers', 'sf:ManagePolicies', 'sf:ReadAudit']),
    ('GroupAdmin', 'Adds and removes members and grants inside one group and its subgroups', '{}', array['sf:ManageMembers', 'sf:ReadPermissions']),
    ('Billing', 'Billing only', '{}', array['sf:ManageBilling', 'sf:ReadPermissions']),
    ('Member', 'Viewer, plus transcripts and files', array['Viewer'], array['sf:ReadTranscript', 'sf:ReadFiles', 'sf:ReadSkill']),
    ('Viewer', 'Sees sessions, their messages and machines, and searches them', '{}', array['sf:ListSessions', 'sf:ReadSession', 'sf:ListMachines'])
$$;

-- * and ? patterns as LIKE.
create or replace function public.sf_glob(pattern text, val text) returns boolean
language sql immutable parallel safe set search_path = '' as $$
  select val like replace(replace(replace(replace(replace(pattern, '\', '\\'), '%', '\%'), '_', '\_'), '*', '%'), '?', '_')
$$;

-- ---- Policies: IAM statements, conditions on session metadata ----

-- The condition keys, and the operators a Condition may use.
create or replace function public.sf_condition_keys() returns text[]
language sql immutable parallel safe set search_path = '' as $$
  select array['sf:Owner', 'sf:Project', 'sf:Repo', 'sf:Path', 'sf:Machine', 'sf:Agent', 'sf:Account', 'sf:Resource',
    'sf:Principal', 'sf:CurrentTime', 'sf:MultiFactorAuth', 'sf:SourceIp']
$$;
create or replace function public.sf_condition_ops() returns text[]
language sql immutable parallel safe set search_path = '' as $$
  select array['StringEquals', 'StringNotEquals', 'StringEqualsIgnoreCase', 'StringLike', 'StringNotLike', 'Bool',
    'DateGreaterThan', 'DateLessThan', 'IpAddress', 'NotIpAddress']
$$;

-- The address a person joined a team with: what its grants and rules know them by. Their
-- account's address may change afterwards, which must not take them out of a rule that names them.
create or replace function public.sf_address(team uuid, who uuid) returns text
language sql stable security definer set search_path = '' as $$
  select m.email from public.sf_members m where m.team_id = team and m.user_id = who
$$;

-- What a request to a team knows about itself: who asks, when, with what sign-in, from where.
create or replace function public.sf_request_context(who uuid, team uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'sf:Principal', public.sf_address(team, who),
    'sf:CurrentTime', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'sf:MultiFactorAuth', case when who = (select auth.uid()) and (select auth.jwt()) ->> 'aal' = 'aal2' then 'true' else 'false' end,
    -- Cloudflare, in front of Supabase, sets cf-connecting-ip itself; the first x-forwarded-for can be the caller's own invention.
    'sf:SourceIp', (select nullif(trim(coalesce(h ->> 'cf-connecting-ip', split_part(h ->> 'x-forwarded-for', ',', 1))), '')
      from (select nullif(current_setting('request.headers', true), '')::jsonb as h) x))
$$;

-- A folder's own name. A Windows path has backslashes too; elsewhere they are part of a name.
create or replace function public.sf_folder_name(cwd text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select case when cwd ~ '^([A-Za-z]:|\\\\)' then regexp_replace(rtrim(cwd, '/\'), '^.*[/\\]', '') else regexp_replace(rtrim(cwd, '/'), '^.*/', '') end
$$;

-- A session's condition keys.
create or replace function public.sf_session_keys(team text, project text, owner text, machine text, agent text, account text,
  cwd text, session text) returns jsonb
language sql immutable parallel safe set search_path = '' as $$
  select jsonb_build_object(
    'sf:Owner', owner,
    'sf:Project', project,
    'sf:Repo', nullif(public.sf_folder_name(cwd), ''),
    'sf:Path', nullif(cwd, ''),
    'sf:Machine', machine,
    'sf:Agent', agent,
    'sf:Account', account,
    'sf:Resource', jsonb_build_array('sfn:' || team || ':session/' || session, 'sfn:' || team || ':project/' || coalesce(project, '-')))
$$;

-- One session's condition keys, from its metadata, and the request's.
create or replace function public.sf_context(s public.sf_sessions, who uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select public.sf_session_keys((select name from public.sf_teams where id = s.team_id), s.project, public.sf_address(s.team_id, s.owner_id),
      (select name from public.sf_machines where id = s.machine_id), s.agent, s.account,
      case when s.meta like 'p1.%' then public.sf_json(s.meta) ->> 'cwd' end, s.id)
    || public.sf_request_context(who, s.team_id)
$$;

-- Whether a Condition holds. Operators AND together, so do keys; a key's
-- values OR. A key the request doesn't have fails every operator but the
-- Not ones, as in IAM. ${sf:Principal} in a value is the caller's email.
create or replace function public.sf_cond(cond jsonb, ctx jsonb) returns boolean
language plpgsql stable set search_path = '' as $$
declare op text; body jsonb; k text; want jsonb; have text[]; wants text[]; hit boolean;
begin
  if cond is null then return true; end if;
  for op, body in select * from jsonb_each(cond) loop
    for k, want in select * from jsonb_each(body) loop
      wants := array(select replace(w, '${sf:Principal}', coalesce(ctx ->> 'sf:Principal', ''))
        from jsonb_array_elements_text(case jsonb_typeof(want) when 'array' then want else jsonb_build_array(want) end) w);
      have := case jsonb_typeof(ctx -> k) when 'array' then array(select jsonb_array_elements_text(ctx -> k))
        when 'string' then array[ctx ->> k] else '{}'::text[] end;
      hit := case op
        when 'StringEquals' then have && wants
        when 'StringNotEquals' then not (have && wants)
        when 'StringEqualsIgnoreCase' then exists (select 1 from unnest(have) h, unnest(wants) w where lower(h) = lower(w))
        when 'StringLike' then exists (select 1 from unnest(have) h, unnest(wants) w where public.sf_glob(w, h))
        when 'StringNotLike' then not exists (select 1 from unnest(have) h, unnest(wants) w where public.sf_glob(w, h))
        when 'Bool' then have && array(select lower(w) from unnest(wants) w)
        else false end;
      if op like 'Date%' or op like '%IpAddress' then
        begin
          hit := case op
            when 'DateGreaterThan' then exists (select 1 from unnest(have) h, unnest(wants) w where h::timestamptz > w::timestamptz)
            when 'DateLessThan' then exists (select 1 from unnest(have) h, unnest(wants) w where h::timestamptz < w::timestamptz)
            when 'IpAddress' then exists (select 1 from unnest(have) h, unnest(wants) w where h::inet <<= w::cidr)
            when 'NotIpAddress' then not exists (select 1 from unnest(have) h, unnest(wants) w where h::inet <<= w::cidr) end;
        exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
          hit := op = 'NotIpAddress'; -- what isn't an address or a date is none of those named
        end;
      end if;
      if not hit then return false; end if;
    end loop;
  end loop;
  return true;
end $$;

-- A statement's Condition, with its Resource (when not *) folded in as sf:Resource.
create or replace function public.sf_statement_cond(x jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select case when r is null then x -> 'Condition'
    else coalesce(x -> 'Condition', '{}') || jsonb_build_object('StringLike', coalesce(x #> '{Condition,StringLike}', '{}') || jsonb_build_object('sf:Resource', r)) end
  from (select case when x -> 'Resource' is null or x -> 'Resource' in ('"*"'::jsonb, '["*"]'::jsonb) then null
    when jsonb_typeof(x -> 'Resource') = 'array' then x -> 'Resource' else jsonb_build_array(x -> 'Resource') end as r) y
$$;

-- Statements, one row per action they match.
create or replace function public.sf_expand(statements jsonb) returns table (effect text, action text, cond jsonb)
language sql stable rows 50 set search_path = '' set jit = off as $$
  select distinct x ->> 'Effect', a.action, public.sf_statement_cond(x)
  from jsonb_array_elements(coalesce(statements, '[]')) x,
    jsonb_array_elements_text(case jsonb_typeof(x -> 'Action') when 'array' then x -> 'Action' else jsonb_build_array(x -> 'Action') end) p,
    unnest(public.sf_actions()) a(action)
  where public.sf_glob(p, a.action)
$$;

-- Refuses a Statement list that isn't well formed, naming what is wrong (the policy lint).
create or replace function public.sf_lint(statements jsonb, deny_only boolean) returns void
language plpgsql stable set search_path = '' as $$
declare x jsonb; v text; op text; body jsonb; k text; want jsonb; bad text;
begin
  if statements is null then return; end if;
  if jsonb_typeof(statements) <> 'array' then raise exception 'sf_invalid: Statement is a list'; end if;
  if jsonb_array_length(statements) > 20 then raise exception 'sf_invalid: 20 statements at most'; end if;
  for x in select * from jsonb_array_elements(statements) loop
    if jsonb_typeof(x) <> 'object' then raise exception 'sf_invalid: each statement is an object'; end if;
    select string_agg(key, ', ') into bad from jsonb_object_keys(x) key where key not in ('Sid', 'Effect', 'Action', 'Resource', 'Condition');
    if bad is not null then raise exception 'sf_invalid: unknown field % in a statement (Sid, Effect, Action, Resource, Condition)', bad; end if;
    if deny_only and x ->> 'Effect' is distinct from 'Deny' then raise exception 'sf_invalid: a guardrail only denies (Effect Deny)'; end if;
    if x ->> 'Effect' is null or x ->> 'Effect' not in ('Allow', 'Deny') then raise exception 'sf_invalid: Effect is Allow or Deny'; end if;
    if x -> 'Action' is null or jsonb_typeof(x -> 'Action') not in ('string', 'array') then raise exception 'sf_invalid: a statement needs Action'; end if;
    for v in select jsonb_array_elements_text(case jsonb_typeof(x -> 'Action') when 'array' then x -> 'Action' else jsonb_build_array(x -> 'Action') end) loop
      if not exists (select 1 from unnest(public.sf_actions()) a where public.sf_glob(v, a)) then
        raise exception 'sf_invalid: no action matches %; sf team check lists them', v;
      end if;
    end loop;
    if x -> 'Resource' is not null then
      if jsonb_typeof(x -> 'Resource') not in ('string', 'array') then raise exception 'sf_invalid: Resource is a pattern or a list of them'; end if;
      for v in select jsonb_array_elements_text(case jsonb_typeof(x -> 'Resource') when 'array' then x -> 'Resource' else jsonb_build_array(x -> 'Resource') end) loop
        if v <> '*' and v !~ '^sfn:[a-z0-9*?-]+:(session|project)/.+$' then
          raise exception 'sf_invalid: Resource % is not * or sfn:<team>:session/<id> or sfn:<team>:project/<name> (* and ? allowed)', v;
        end if;
      end loop;
    end if;
    if x -> 'Condition' is not null then
      if jsonb_typeof(x -> 'Condition') <> 'object' then raise exception 'sf_invalid: Condition is an object'; end if;
      for op, body in select * from jsonb_each(x -> 'Condition') loop
        if not (op = any(public.sf_condition_ops())) then raise exception 'sf_invalid: unknown condition operator %; known: %', op, array_to_string(public.sf_condition_ops(), ', '); end if;
        if jsonb_typeof(body) <> 'object' then raise exception 'sf_invalid: % takes {"<key>": <value or list>}', op; end if;
        for k, want in select * from jsonb_each(body) loop
          if not (k = any(public.sf_condition_keys())) then raise exception 'sf_invalid: unknown condition key %; known: %', k, array_to_string(public.sf_condition_keys(), ', '); end if;
          if jsonb_typeof(want) not in ('string', 'array') then raise exception 'sf_invalid: % values are text, or a list of text', k; end if;
          -- Resource becomes this very condition (sf_statement_cond), and would take its place.
          if op = 'StringLike' and k = 'sf:Resource' and x -> 'Resource' is not null then
            raise exception 'sf_invalid: a statement names sessions and projects in Resource or by StringLike of sf:Resource, not both';
          end if;
          -- What goes through sf-api or the web app comes from their server's address, not the person's. A rule that
          -- names who may come in refuses those; one that names who may not would let them by.
          if k = 'sf:SourceIp' and (x ->> 'Effect' = 'Deny') = (op not like '%Not%') then
            raise exception 'sf_invalid: % by % of sf:SourceIp would not hold: through the web app or the API, a request has their address and not the person''s. Name the addresses you trust instead: % with %',
              x ->> 'Effect', op, x ->> 'Effect', case when x ->> 'Effect' = 'Deny' then 'NotIpAddress' else 'IpAddress' end;
          end if;
          for v in select jsonb_array_elements_text(case jsonb_typeof(want) when 'array' then want else jsonb_build_array(want) end) loop
            if op = 'Bool' and lower(v) not in ('true', 'false') then raise exception 'sf_invalid: Bool takes true or false'; end if;
            if op like 'Date%' then perform v::timestamptz; end if;
            if op like '%IpAddress' then perform v::cidr; end if;
          end loop;
        end loop;
      end loop;
    end if;
  end loop;
exception when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then
  raise exception 'sf_invalid: a Date or IpAddress value is not a date or an address (%)', v;
end $$;

-- A role's statements: its own and those of the roles it extends (5 deep at
-- most), one row per action, Actions as plain Allows.
create or replace function public.sf_role_statements(team uuid, role text) returns table (effect text, action text, cond jsonb)
language sql stable rows 50 set search_path = '' set jit = off as $$
  with recursive roles as (
    select name, extends, actions, '[]'::jsonb as statements from public.sf_builtin_roles()
    union all
    select name, extends, actions, statements from public.sf_roles where team_id = team
  ), tree (name, depth) as (
    select role, 1
    union
    select x, t.depth + 1 from tree t join roles r on r.name = t.name, unnest(r.extends) x where t.depth < 5
  )
  , st as (
    select 'Allow' as effect, p, null::jsonb as cond from tree t join roles r on r.name = t.name, unnest(r.actions) p
    union all
    select x ->> 'Effect', p, public.sf_statement_cond(x)
    from tree t join roles r on r.name = t.name, jsonb_array_elements(r.statements) x,
      jsonb_array_elements_text(case jsonb_typeof(x -> 'Action') when 'array' then x -> 'Action' else jsonb_build_array(x -> 'Action') end) p
  )
  select distinct st.effect, a.action, st.cond from st, unnest(public.sf_actions()) a(action) where public.sf_glob(st.p, a.action)
$$;

-- Every action a role names, to allow or to deny, with or without a condition: what nobody may
-- grant, take back or write beyond their own. A Deny counts like an Allow, since putting one on
-- someone, or taking it off, changes what they may do just as much.
create or replace function public.sf_role_actions(team uuid, role text) returns setof text
language sql stable set search_path = '' as $$
  select distinct action from public.sf_role_statements(team, role)
$$;

-- A group and every group under it.
create or replace function public.sf_group_tree(team uuid, root text) returns setof text
language sql stable set search_path = '' as $$
  with recursive g (name, depth) as (
    select root, 1
    union
    select c.name, g.depth + 1 from g join public.sf_groups c on c.team_id = team and c.parent = g.name where g.depth < 5
  )
  select name from g
$$;

-- A group and every group above it: where grants on group:<name> may come from.
create or replace function public.sf_group_line(team uuid, leaf text) returns setof text
language sql stable set search_path = '' as $$
  with recursive g (name, parent, depth) as (
    select name, parent, 1 from public.sf_groups where team_id = team and name = leaf
    union
    select p.name, p.parent, g.depth + 1 from g join public.sf_groups p on p.team_id = team and p.name = g.parent where g.depth < 6
  )
  select name from g
$$;

-- The members a grant reaches: one person, or everyone in a group and its subgroups. Joined members only.
create or replace function public.sf_principal_users(team uuid, principal text) returns setof uuid
language sql stable set search_path = '' as $$
  select m.user_id from public.sf_members m
  where principal like 'user:%' and m.team_id = team and m.email = substr(principal, 6) and m.joined_at is not null
  union
  select gm.user_id from public.sf_group_members gm
  where principal like 'group:%' and gm.team_id = team and gm.group_name in (select public.sf_group_tree(team, substr(principal, 7)))
$$;

-- Every member's statements in a team: from grants (until they end), the
-- base role, and the team's guardrails, which reach every member. A role's
-- Deny does not reach an Owner: an Admin could take the team from them with one.
create or replace function public.sf_compiled(team uuid)
returns table (user_id uuid, effect text, action text, scope text, cond jsonb, sid text, until timestamptz)
language sql stable security definer rows 50 set search_path = '' set jit = off as $$
  with b as materialized (
    select b.principal, b.role, b.scope, b.expires_at from public.sf_bindings b where b.team_id = team and (b.expires_at is null or b.expires_at > now())
  ), roles as materialized (
    select r.role, st.effect, st.action, st.cond
    from (select role from b union select base_role from public.sf_teams where id = team) r, public.sf_role_statements(team, r.role) st
  ), who as materialized (
    select p.principal, u from (select distinct principal from b) p, public.sf_principal_users(team, p.principal) u
  ), owners as materialized (
    select w.u from b join who w on w.principal = b.principal where b.role = 'Owner' and b.scope = 'team' and b.expires_at is null
  )
  select w.u, r.effect, r.action, b.scope, r.cond, b.role, b.expires_at
  from b join who w on w.principal = b.principal join roles r on r.role = b.role
  where r.effect = 'Allow' or w.u not in (select u from owners)
  union all
  select m.user_id, r.effect, r.action, 'team', r.cond, 'base', null
  from public.sf_members m join public.sf_teams t on t.id = m.team_id join roles r on r.role = t.base_role
  where m.team_id = team and m.joined_at is not null
  union all
  select m.user_id, 'Deny', e.action, 'team', e.cond, 'guardrail:' || p.name, null
  from public.sf_policies p, public.sf_members m, public.sf_expand(p.statements) e
  where p.team_id = team and m.team_id = team and m.joined_at is not null
$$;

-- Turns them into sf_grants (plain Allows, one hashed lookup) and sf_rules
-- (Allows with a condition or resource, and every Deny). Runs in the same
-- transaction as every change.
create or replace function public.sf_compile(team uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.sf_grants where team_id = team;
  delete from public.sf_rules where team_id = team;
  insert into public.sf_grants (team_id, user_id, action, scope, sid, until)
  select distinct team, c.user_id, c.action, c.scope, c.sid, c.until from public.sf_compiled(team) c where c.effect = 'Allow' and c.cond is null;
  insert into public.sf_rules (team_id, user_id, effect, action, scope, cond, sid, until)
  select distinct team, c.user_id, c.effect, c.action, c.scope, c.cond, c.sid, c.until from public.sf_compiled(team) c where not (c.effect = 'Allow' and c.cond is null);
end $$;

-- Grants given --until end here, a few minutes after their time at most
-- (every lookup also checks the time, so they stop working on the dot).
create or replace function public.sf_expire_grants() returns void
language plpgsql security definer set search_path = '' as $$
declare t uuid;
begin
  for t in select distinct team_id from public.sf_bindings where expires_at <= now() loop
    insert into public.sf_audit (team_id, actor, action, resource, decision, detail)
    select t, null, 'sf:ManageMembers', 'sfn:' || (select name from public.sf_teams where id = t) || ':team', 'ALLOW',
      jsonb_build_object('change', 'expired', 'who', b.principal, 'role', b.role, 'on', b.scope)
    from public.sf_bindings b where b.team_id = t and b.expires_at <= now();
    delete from public.sf_bindings where team_id = t and expires_at <= now();
    perform public.sf_compile(t);
  end loop;
end $$;
select cron.schedule('sf-expire-grants', '*/5 * * * *', 'select public.sf_expire_grants()');

-- Where a session belongs: the most specific team project that matches its
-- folder and machine, among the teams its owner has joined; else nowhere
-- (personal). On a team-owned machine, only that team's projects, and the
-- team itself (no project) when none matches.
create or replace function public.sf_session_place(owner uuid, meta text, machine uuid)
returns table (team_id uuid, project text)
language sql stable security definer set search_path = '' as $$
  with s as (
    select coalesce(case when meta like 'p1.%' then public.sf_json(meta) ->> 'cwd' end, '') as cwd,
      coalesce((select name from public.sf_machines where id = machine), '') as host,
      (select mm.team_id from public.sf_machines mm join public.sf_members m on m.team_id = mm.team_id and m.user_id = owner and m.joined_at is not null
        where mm.id = machine) as mteam
  ), hit as (
    select p.team_id, p.name, 0 as k,
      (cardinality(p.repos) > 0)::int + (cardinality(p.machines) > 0)::int as specific,
      (select max(length(replace(replace(x, '*', ''), '?', ''))) from unnest(p.repos || p.machines) x) as len
    from public.sf_projects p
    join public.sf_members m on m.team_id = p.team_id and m.user_id = owner and m.joined_at is not null, s
    -- A pattern of wildcards only would share everything. sf_permission_project refuses one, and here it matches nothing.
    where (cardinality(p.repos) = 0 or exists (select 1 from unnest(p.repos) r where s.cwd <> '' and r ~ '[^*?/\\]' and
        public.sf_glob(r, case when r ~ '[/\\]' then s.cwd else public.sf_folder_name(s.cwd) end)))
      and (cardinality(p.machines) = 0 or exists (select 1 from unnest(p.machines) x where x ~ '[^*?/\\]' and public.sf_glob(x, s.host)))
      and (s.mteam is null or p.team_id = s.mteam)
    union all
    select s.mteam, null, 1, 0, 0 from s where s.mteam is not null
  )
  select team_id, name from hit order by k, specific desc, len desc, name limit 1
$$;

-- Keeps team_id and project right on every write, whatever the writer sent:
-- an owner can't put a session into a team or project the rules don't. A new
-- row is placed before it is written. What an add-on brought (docs/addons.md) is its owner's
-- alone, wherever its machine belongs: people who are in no team may have written in it.
create or replace function public.sf_place_session() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.team_id := null;
  new.project := null;
  if new.agent in ('claude', 'codex') and exists (select 1 from public.sf_members where user_id = new.owner_id and joined_at is not null) then
    select p.team_id, p.project into new.team_id, new.project from public.sf_session_place(new.owner_id, new.meta, new.machine_id) p;
  end if;
  return new;
end $$;
drop trigger if exists sf_place_session on public.sf_sessions;
create trigger sf_place_session before insert on public.sf_sessions
  for each row execute function public.sf_place_session();

-- Gives these sessions the place their folder and machine have now, or else the team their owner
-- shared them with by themselves (sf_shares), while they are in it. Many sessions share a
-- folder, so each folder is placed once: placing every session took longer than a request
-- may in a team with tens of thousands.
create or replace function public.sf_place(sessions text[]) returns void
language plpgsql security definer set search_path = '' set jit = off as $$
begin
  if cardinality(sessions) = 0 then return; end if;
  perform set_config('sf.placing', 'on', true);
  with mine as materialized (
    select x.id, x.owner_id, x.machine_id, x.team_id, x.project, x.agent not in ('claude', 'codex') as own,
      coalesce(case when x.meta like 'p1.%' then public.sf_json(x.meta) ->> 'cwd' end, '') as cwd,
      (select h.team_id from public.sf_shares h join public.sf_members m on m.team_id = h.team_id and m.user_id = x.owner_id and m.joined_at is not null
        where h.session_id = x.id) as shared
    from public.sf_sessions x where x.id = any (sessions)
  ), folder as materialized (
    select f.owner_id, f.machine_id, f.cwd, f.own, p.team_id, p.project
    from (select distinct owner_id, machine_id, cwd, own from mine) f
    left join lateral public.sf_session_place(f.owner_id, 'p1.' || jsonb_build_object('cwd', f.cwd)::text, f.machine_id) p on not f.own
  ), moved as materialized (
    select m.id, coalesce(f.team_id, m.shared) as team_id, f.project
    from mine m join folder f on f.owner_id = m.owner_id and f.machine_id = m.machine_id and f.cwd = m.cwd and f.own = m.own
    where m.team_id is distinct from coalesce(f.team_id, m.shared) or m.project is distinct from f.project
  )
  update public.sf_sessions s set team_id = v.team_id, project = v.project from moved v where s.id = v.id;
  perform set_config('sf.placing', 'off', true);
end $$;

-- A changed row is put right after its statement, and not before it is written: with a
-- before-update row trigger on the table, Postgres builds the search column of every row
-- it updates again, and moving a team's sessions then takes longer than a request may.
-- Someone in no team costs nothing here.
create or replace function public.sf_place_changed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if current_setting('sf.placing', true) = 'on' then return null; end if;
  perform public.sf_place(array(
    select n.id from written n left join was w on w.id = n.id
    where (w.id is null or w.meta is distinct from n.meta or w.machine_id is distinct from n.machine_id
        or w.team_id is distinct from n.team_id or w.project is distinct from n.project)
      and (n.team_id is not null or n.project is not null
        or exists (select 1 from public.sf_members m where m.user_id = n.owner_id and m.joined_at is not null))));
  return null;
end $$;
drop trigger if exists sf_place_changed on public.sf_sessions;
create trigger sf_place_changed after update on public.sf_sessions
  referencing old table as was new table as written for each statement execute function public.sf_place_changed();

-- Places every session of these people again (after a project or membership changes).
create or replace function public.sf_replace(owners uuid[], machine uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.sf_place(array(select x.id from public.sf_sessions x where x.owner_id = any (owners) and (machine is null or x.machine_id = machine)));
end $$;

-- A session follows its machine's name, which a project may go by.
create or replace function public.sf_machine_renamed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.sf_members where user_id = new.owner_id and joined_at is not null) then
    perform public.sf_replace(array[new.owner_id], new.id);
  end if;
  return null;
end $$;
create or replace trigger sf_machine_renamed after update on public.sf_machines
  for each row when (old.name is distinct from new.name) execute function public.sf_machine_renamed();

-- The caller's plain scopes for one action: (team, null) for the whole team, (team, project) for one project.
create or replace function public.sf_scopes(act text) returns table (team_id uuid, project text)
language sql stable security definer set search_path = '' as $$
  select g.team_id, case when g.scope = 'team' then null else substr(g.scope, 9) end
  from public.sf_grants g
  where g.user_id = (select auth.uid()) and g.action = act and (g.scope = 'team' or g.scope like 'project:%')
    and (g.until is null or g.until > now()) and (select public.sf_session_live())
$$;
-- The caller's rules for one action (conditional Allows, Denies), on team and project scopes.
create or replace function public.sf_my_rules(act text) returns table (team_id uuid, effect text, project text, cond jsonb, sid text)
language sql stable security definer set search_path = '' as $$
  select r.team_id, r.effect, case when r.scope = 'team' then null else substr(r.scope, 9) end, r.cond, r.sid
  from public.sf_rules r
  where r.user_id = (select auth.uid()) and r.action = act and (r.scope = 'team' or r.scope like 'project:%')
    and (r.until is null or r.until > now()) and (select public.sf_session_live())
$$;
-- Team sessions the caller may act on (never their own: the owner policies cover those), each
-- with its machine, owner and team. Plain grants are a lookup by team and project. A rule (an
-- Allow with a condition, a Deny) is asked once for all the sessions alike in what a rule can look
-- at, not once per session: a team has few people, machines and folders, and many sessions.
create or replace function public.sf_team_reach(act text) returns table (session text, machine uuid, owner uuid, team uuid)
language plpgsql stable security definer rows 50 set search_path = '' set jit = off set plan_cache_mode = force_custom_plan as $$
declare me uuid := (select auth.uid());
  -- The teams it can be about are found first and the list planned for them: one team may hold
  -- a few sessions and another most of the project's, and a plan for any team reads them all.
  teams uuid[] := array(select g.team_id from public.sf_scopes(act) g union select r.team_id from public.sf_my_rules(act) r where r.effect = 'Allow');
begin
  if cardinality(teams) = 0 then return; end if;
  if not exists (select 1 from public.sf_my_rules(act)) then
    return query
    with g as materialized (select * from public.sf_scopes(act))
    select s.id, s.machine_id, s.owner_id, s.team_id from public.sf_sessions s
    where s.team_id = any (teams) and s.deleted_at is null and s.owner_id <> me
      and exists (select 1 from g where g.team_id = s.team_id and (g.project is null or g.project = s.project));
    return;
  end if;
  return query
  with g as materialized (select * from public.sf_scopes(act)),
  r as materialized (select * from public.sf_my_rules(act)),
  t as materialized (
    select tt.id, tt.name, public.sf_request_context(me, tt.id) as request from public.sf_teams tt where tt.id = any (teams)
  ),
  -- The sf:Resource values that can match a session's own name: all but those for a project.
  n as materialized (
    select distinct t.id as team_id, 'sfn:' || t.name || ':session/' as stem, w.v
    from r join t on t.id = r.team_id, jsonb_each(r.cond) o,
      jsonb_array_elements_text(case jsonb_typeof(o.value -> 'sf:Resource') when 'array' then o.value -> 'sf:Resource'
        when 'string' then jsonb_build_array(o.value -> 'sf:Resource') else '[]' end) x,
      replace(x, '${sf:Principal}', coalesce(t.request ->> 'sf:Principal', '')) w(v)
    where w.v !~ '^sfn:[^/]*:project/'
  ),
  -- Sessions alike: the same team, project, person, machine, agent and account; the same folder,
  -- read only if a rule looks at it; and the same answer from each of those values, asked only
  -- if there are any. A session a value names exactly is alike to no other.
  k as (
    select s.team_id, s.project, s.owner_id, s.machine_id, s.agent, s.account, s.cwd, s.named, min(s.id) as one, array_agg(s.id) as ids
    from (
      select ss.id, ss.team_id, ss.project, ss.owner_id, ss.machine_id, ss.agent, ss.account,
        case when (select exists (select 1 from r, jsonb_each(r.cond) o where o.value ?| array['sf:Repo', 'sf:Path'])) and ss.meta like 'p1.%'
          then public.sf_json(ss.meta) ->> 'cwd' end as cwd,
        case when (select exists (select 1 from n)) then array(
          select case when lower(n.stem || ss.id) = lower(n.v) then '=' || ss.id else public.sf_glob(n.v, n.stem || ss.id)::text end
          from n where n.team_id = ss.team_id order by n.v) end as named
      from public.sf_sessions ss
      where ss.team_id = any (teams) and ss.deleted_at is null and ss.owner_id <> me
    ) s
    group by 1, 2, 3, 4, 5, 6, 7, 8
  ),
  c as materialized (
    select k.team_id, k.project, k.owner_id, k.machine_id, k.ids,
      public.sf_session_keys(t.name, k.project, o.email, m.name, k.agent, k.account, k.cwd, k.one) || t.request as ctx
    from k join t on t.id = k.team_id
      left join public.sf_members o on o.team_id = k.team_id and o.user_id = k.owner_id
      left join public.sf_machines m on m.id = k.machine_id
  )
  select unnest(c.ids), c.machine_id, c.owner_id, c.team_id from c
  where (exists (select 1 from g where g.team_id = c.team_id and (g.project is null or g.project = c.project))
      or exists (select 1 from r where r.effect = 'Allow' and r.team_id = c.team_id and (r.project is null or r.project = c.project)
        and public.sf_cond(r.cond, c.ctx)))
    and not exists (select 1 from r where r.effect = 'Deny' and r.team_id = c.team_id and (r.project is null or r.project = c.project)
      and public.sf_cond(r.cond, c.ctx));
end $$;
revoke execute on function public.sf_team_reach(text) from public, anon, authenticated;
-- The sessions alone: what the read policies ask, at most once per statement.
create or replace function public.sf_team_sessions(act text) returns setof text
language plpgsql stable security definer rows 50 set search_path = '' as $$
begin
  return query select r.session from public.sf_team_reach(act) r;
end $$;
-- Machines the caller sees: those with team sessions they may list, where they may list
-- machines too, and the team's own machines, for anyone who may list machines team-wide.
-- A Deny wins, as for sessions.
create or replace function public.sf_team_machines() returns setof uuid
language sql stable security definer set search_path = '' as $$
  with deny as materialized (select * from public.sf_my_rules('sf:ListMachines') where effect = 'Deny' and project is null),
  t as materialized (
    select tt.id, tt.name, public.sf_request_context((select auth.uid()), tt.id) as request
    from public.sf_teams tt where tt.id in (select team_id from deny)
  )
  select l.machine from public.sf_team_reach('sf:ListSessions') l join public.sf_team_reach('sf:ListMachines') m on m.session = l.session
  union
  select m.id from public.sf_machines m
  where m.team_id in (select g.team_id from public.sf_scopes('sf:ListMachines') g where g.project is null)
    and m.owner_id <> (select auth.uid())
    and not exists (select 1 from deny r join t on t.id = r.team_id where r.team_id = m.team_id
      and public.sf_cond(r.cond, t.request || jsonb_build_object('sf:Machine', m.name,
        'sf:Owner', public.sf_address(m.team_id, m.owner_id),
        'sf:Resource', jsonb_build_array('sfn:' || t.name || ':team'))))
$$;

-- Whose rows the caller can see any of: their own, and those of the people
-- they share a team with. The first thing every read is narrowed by, since it is
-- what Postgres can look up in an index; the rest of the policy decides row by row.
create or replace function public.sf_readable_owners() returns setof uuid
language sql stable security definer rows 5 set search_path = '' as $$
  select (select auth.uid())
  union
  select o.user_id from public.sf_members me join public.sf_members o on o.team_id = me.team_id
  where me.user_id = (select auth.uid()) and me.joined_at is not null and o.joined_at is not null
$$;
revoke execute on function public.sf_readable_owners() from public, anon;
grant execute on function public.sf_readable_owners() to authenticated;

-- Reads: your own rows, and others' only through those functions, which run at
-- most once per statement; writes stay the owner's (policies above).
do $$
declare t text; col text; team text;
begin
  foreach t in array array['sf_sessions:id:sf_team_sessions(''sf:ListSessions'')', 'sf_messages:session_id:sf_team_sessions(''sf:ReadSession'')',
    'sf_chunks:session_id:sf_team_sessions(''sf:ReadSession'')', 'sf_files:session_id:sf_team_sessions(''sf:ReadFiles'')', 'sf_machines:id:sf_team_machines()'] loop
    col := split_part(t, ':', 2);
    team := substr(t, length(split_part(t, ':', 1)) + length(col) + 3);
    t := split_part(t, ':', 1);
    execute format('create policy sf_read on public.%I for select to authenticated using (owner_id = any (array(select public.sf_readable_owners())) and (owner_id = (select auth.uid()) or %I in (select public.%s)))', t, col, team);
  end loop;
end $$;

-- The audit log: each row carries the hash of the one before it in its team,
-- so a row changed or taken out breaks the chain. Nothing updates or deletes
-- rows but the yearly prune.
create or replace function public.sf_audit_chain() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op <> 'INSERT' then
    if current_setting('sf.prune', true) = 'on' and tg_op = 'DELETE' then return old; end if;
    raise exception 'the audit log is append-only';
  end if;
  perform pg_advisory_xact_lock(hashtext('sf_audit:' || new.team_id::text));
  new.prev := (select hash from public.sf_audit where team_id = new.team_id order by id desc limit 1);
  new.hash := encode(sha256(convert_to(concat_ws('|', new.prev, new.team_id, new.at, new.actor, new.action, new.resource, new.decision, new.detail::text), 'UTF8')), 'hex');
  return new;
end $$;
drop trigger if exists sf_audit_chain on public.sf_audit;
create trigger sf_audit_chain before insert or update or delete on public.sf_audit
  for each row execute function public.sf_audit_chain();
create or replace function public.sf_prune_audit() returns void language plpgsql security definer set search_path = '' as $$
begin
  perform set_config('sf.prune', 'on', true);
  delete from public.sf_audit where at < now() - interval '1 year';
end $$;
select cron.schedule('sf-prune-audit', '41 3 * * *', 'select public.sf_prune_audit()');

create or replace function public.sf_log(team uuid, act text, res text, decision text, detail jsonb default '{}')
returns void language sql security definer set search_path = '' as $$
  insert into public.sf_audit (team_id, actor, action, resource, decision, detail)
  values (team, (select auth.uid()), act, res, decision, coalesce(detail, '{}'))
$$;

-- The evaluator. One answer for one person, action and resource:
-- ALLOW (with the grant it came from), DENY, or NOT_FOUND when the person
-- may not even know the resource is there. Resources are
-- sfn:<team>:team, sfn:<team>:session/<id>, sfn:<team>:project/<name>,
-- sfn:<team>:group/<name>, sfn:<team>:role/<name>, sfn:<team>:audit.
create or replace function public.sf_authorize_for(who uuid, act text, res text, about jsonb default '{}')
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  parts text[] := regexp_match(res, '^sfn:([a-z0-9-]+):(team|audit|(session|project|group|role)/(.+))$');
  t public.sf_teams;
  kind text;
  rid text;
  s public.sf_sessions;
  scopes text[] := array['team'];
  sid text;
  ctx jsonb;
  tok jsonb := case when who = (select auth.uid()) then public.sf_token_scope() end;
begin
  if who is null or parts is null or not (act = any(public.sf_actions())) then
    return jsonb_build_object('decision', 'NOT_FOUND');
  end if;
  select * into t from public.sf_teams where name = parts[1];
  kind := coalesce(parts[3], parts[2]);
  rid := parts[4];
  if kind = 'session' then
    select * into s from public.sf_sessions ss where ss.id = rid and ss.deleted_at is null;
  end if;
  -- A token made with --project or --action reaches no more than that, of your own sessions too.
  if tok is not null then
    if tok ? 'actions' and not exists (select 1 from jsonb_array_elements_text(tok -> 'actions') a where public.sf_glob(a, act)) then
      return jsonb_build_object('decision', 'DENY', 'sid', 'TokenScope');
    end if;
    if tok ? 'projects' and not ((kind = 'session' and s.project is not null and tok -> 'projects' ? s.project)
      or (kind = 'project' and tok -> 'projects' ? rid)) then
      return jsonb_build_object('decision', 'DENY', 'sid', 'TokenScope');
    end if;
  end if;
  if kind = 'session' and s.owner_id = who then return jsonb_build_object('decision', 'ALLOW', 'sid', 'Self'); end if;
  if t.id is null or not exists (select 1 from public.sf_members where team_id = t.id and user_id = who and joined_at is not null) then
    return jsonb_build_object('decision', 'NOT_FOUND');
  end if;
  if kind = 'session' then
    if s.team_id is distinct from t.id then return jsonb_build_object('decision', 'NOT_FOUND'); end if;
    scopes := scopes || ('project:' || s.project);
  elsif kind = 'project' then
    if not exists (select 1 from public.sf_projects where team_id = t.id and name = rid) then return jsonb_build_object('decision', 'NOT_FOUND'); end if;
    scopes := scopes || ('project:' || rid);
  elsif kind = 'group' then
    if not exists (select 1 from public.sf_groups where team_id = t.id and name = rid) then return jsonb_build_object('decision', 'NOT_FOUND'); end if;
    scopes := scopes || array(select 'group:' || g from public.sf_group_line(t.id, rid) g);
  end if;
  -- Guardrail: managing the team needs a second factor where the team asks for one.
  if t.require_mfa and act in ('sf:ManageMembers', 'sf:ManagePolicies', 'sf:ManageBilling')
    and who = (select auth.uid()) and coalesce((select auth.jwt()) ->> 'aal', 'aal1') <> 'aal2' then
    return jsonb_build_object('decision', 'DENY', 'sid', 'RequireMFA');
  end if;
  -- Then as IAM: an explicit Deny wins, then any Allow; nothing else allows.
  if exists (select 1 from public.sf_rules r where r.user_id = who and r.team_id = t.id and r.action = act and r.scope = any(scopes)
      and (r.until is null or r.until > now())) then
    ctx := case when kind = 'session' then public.sf_context(s, who)
      else jsonb_build_object('sf:Resource', jsonb_build_array(res)) || about || public.sf_request_context(who, t.id) end;
    select r.sid into sid from public.sf_rules r where r.user_id = who and r.team_id = t.id and r.action = act and r.scope = any(scopes)
      and r.effect = 'Deny' and (r.until is null or r.until > now()) and public.sf_cond(r.cond, ctx) limit 1;
    if sid is not null then return jsonb_build_object('decision', 'DENY', 'sid', sid); end if;
  end if;
  select g.sid into sid from public.sf_grants g where g.user_id = who and g.team_id = t.id and g.action = act and g.scope = any(scopes)
    and (g.until is null or g.until > now()) limit 1;
  if sid is not null then return jsonb_build_object('decision', 'ALLOW', 'sid', sid); end if;
  if ctx is not null then
    select r.sid into sid from public.sf_rules r where r.user_id = who and r.team_id = t.id and r.action = act and r.scope = any(scopes)
      and r.effect = 'Allow' and (r.until is null or r.until > now()) and public.sf_cond(r.cond, ctx) limit 1;
    if sid is not null then return jsonb_build_object('decision', 'ALLOW', 'sid', sid); end if;
  end if;
  -- A session the person can't even list is one they don't learn exists.
  if kind = 'session' and (act = 'sf:ListSessions' or (public.sf_authorize_for(who, 'sf:ListSessions', res)) ->> 'decision' <> 'ALLOW') then
    return jsonb_build_object('decision', 'NOT_FOUND');
  end if;
  return jsonb_build_object('decision', 'DENY');
end $$;

-- ---- sf team: every change, through these ----

create or replace function public.sf_me() returns table (id uuid, email text)
language sql stable security definer set search_path = '' as $$
  select u.id, lower(u.email) from auth.users u where u.id = (select auth.uid())
$$;

-- The caller's team, or an error that doesn't say whether a team by that name exists.
create or replace function public.sf_my_team(team_name text) returns public.sf_teams
language plpgsql stable security definer set search_path = '' as $$
declare t public.sf_teams;
begin
  perform public.sf_check_signin();
  select tt.* into t from public.sf_teams tt join public.sf_members m on m.team_id = tt.id
  where tt.name = team_name and m.user_id = (select auth.uid()) and m.joined_at is not null;
  if t.id is null then raise exception 'sf_not_found: no team %', team_name using errcode = 'P0002'; end if;
  return t;
end $$;

-- The same for a change: one at a time in a team, from here to the end of the transaction (sf_log
-- takes the same lock). Two Owners who take each other's role away at once would leave it none.
create or replace function public.sf_change_team(team_name text) returns public.sf_teams
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams := public.sf_my_team(team_name);
begin
  perform pg_advisory_xact_lock(hashtext('sf_audit:' || t.id::text));
  return public.sf_my_team(team_name);
end $$;

-- Changes come only from a sign-in that wasn't ended and a machine that isn't revoked, like every
-- other write. These functions run without the policies, so they ask here.
create or replace function public.sf_check_machine(machine uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.sf_check_signin();
  if not exists (select 1 from public.sf_machines where id = machine and owner_id = (select auth.uid()) and revoked_at is null) then
    raise exception 'sf_denied: this machine is revoked or not yours' using errcode = '42501';
  end if;
end $$;

-- Allowed, or an error after logging the denial (in its own row, kept even though the change rolls back).
create or replace function public.sf_need(t public.sf_teams, act text, res text) returns text
language plpgsql security definer set search_path = '' as $$
declare d jsonb := public.sf_authorize_for((select auth.uid()), act, res);
begin
  if d ->> 'decision' = 'ALLOW' then return d ->> 'sid'; end if;
  perform public.sf_log(t.id, act, res, d ->> 'decision', jsonb_build_object('sid', d ->> 'sid'));
  return null;
end $$;

-- What a denial says: the action, the resource, and why.
create or replace function public.sf_refusal(act text, res text, why text default null) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('error', format('Not allowed: %s on %s%s.', act, res, coalesce(' (' || why || ')', '')))
$$;

-- sf team put session <id>, and with share false sf team rm session <id>: one session of the
-- caller's own is the team's, or theirs alone again. It needs no role: a session is its owner's to
-- share, and what teammates may do with it is what their roles give on the whole team. A session
-- is in one team at a time, so one that is another's already stays there.
create or replace function public.sf_permission_session(team_name text, session text, machine uuid, share boolean default true) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; s public.sf_sessions;
begin
  perform public.sf_check_machine(machine);
  if public.sf_token_scope() is not null then raise exception 'sf_denied: this token may not share sessions' using errcode = '42501'; end if;
  t := public.sf_change_team(team_name);
  select * into s from public.sf_sessions x where x.id = session and x.owner_id = (select auth.uid()) and x.deleted_at is null;
  if s.id is null then raise exception 'sf_not_found: no session % of yours in Supabase (only its owner shares a session)', session using errcode = 'P0002'; end if;
  if share then
    if s.agent not in ('claude', 'codex') then raise exception 'sf_invalid: an add-on brought this session, and those are never shared with a team'; end if;
    if s.team_id <> t.id then
      raise exception 'sf_invalid: this session is in the team % already, and a session is in one team at a time', (select name from public.sf_teams where id = s.team_id);
    end if;
    insert into public.sf_shares (session_id, team_id) values (s.id, t.id) on conflict (session_id) do update set team_id = excluded.team_id;
  else
    delete from public.sf_shares where session_id = s.id and team_id = t.id;
    if not found then
      raise exception 'sf_not_found: this session was not shared with % by itself%', t.name,
        case when s.team_id = t.id then ': it is there for its folder or its machine' else '' end using errcode = 'P0002';
    end if;
  end if;
  perform public.sf_place(array[s.id]);
  perform public.sf_log(t.id, 'sf:ReadSession', 'sfn:' || t.name || ':session/' || s.id, 'ALLOW',
    jsonb_build_object('change', case when share then 'shared' else 'no longer shared' end));
  -- Where it is now: a folder or machine that is the team's keeps it there.
  select * into s from public.sf_sessions x where x.id = s.id;
  return jsonb_build_object('session', s.id, 'team', (select name from public.sf_teams where id = s.team_id), 'project', s.project);
end $$;

-- How long the caller holds every action of a role in a scope: for good (infinity), until the
-- first of their own grants for it ends, or not at all (-infinity). Nobody gives, takes back or
-- writes more than they hold, or for longer: a grant that ends would live on in what was made with it.
create or replace function public.sf_held_until(t public.sf_teams, role text, scope text) returns timestamptz
language sql stable security definer set search_path = '' as $$
  select coalesce(min(coalesce((
    select max(coalesce(g.until, 'infinity')) from public.sf_grants g
    where g.user_id = (select auth.uid()) and g.team_id = t.id and g.action = a
      and (g.until is null or g.until > now())
      and (g.scope = 'team' or g.scope = $3
        or ($3 like 'group:%' and g.scope in (select 'group:' || x from public.sf_group_line(t.id, substr($3, 7)) x)))), '-infinity')), 'infinity')
  from public.sf_role_actions(t.id, role) a
$$;

-- Whether the caller may decide who is in a group. Being in it gives what it and the groups above
-- it were granted, so only someone who holds as much, for as long, decides: an Admin can't step
-- into a group of Owners, or put an Owner out of it, and someone who only manages members can't
-- hand out a group's sessions.
create or replace function public.sf_can_fill(t public.sf_teams, grp text) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (
    select 1 from public.sf_bindings b
    where b.team_id = t.id and b.principal in (select 'group:' || g from public.sf_group_line(t.id, grp) g)
      and (b.expires_at is null or b.expires_at > now())
      and public.sf_held_until(t, b.role, b.scope) < coalesce(b.expires_at, 'infinity'))
$$;

-- Whether the caller manages this principal: team-wide, or as admin of a group above it.
create or replace function public.sf_manages(t public.sf_teams, principal text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from (
      select 'team' as r
      union all select 'group/' || substr(principal, 7) where principal like 'group:%'
      union all select 'group/' || gm.group_name from public.sf_group_members gm
        join public.sf_members m on m.user_id = gm.user_id and m.team_id = gm.team_id
        where principal like 'user:%' and gm.team_id = t.id and m.email = substr(principal, 6)) x
    where public.sf_authorize_for((select auth.uid()), 'sf:ManageMembers', 'sfn:' || t.name || ':' || x.r) ->> 'decision' = 'ALLOW')
$$;

-- Takes a team's machines out of it, with what they offered it: everyone's, or one person's.
create or replace function public.sf_unlink_machines(team uuid, owner uuid default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform set_config('sf.vouch', 'on', true);
  update public.sf_machines set team_id = null, team_commands = false, team_start = false
    where team_id = team and (owner is null or owner_id = owner);
  perform set_config('sf.vouch', 'off', true);
end $$;

-- An address only an invite let in may no longer sign up once no team invites it.
create or replace function public.sf_forget_invites() returns void
language sql security definer set search_path = '' as $$
  delete from public.sf_allowed_emails a where a.invited
    and not exists (select 1 from public.sf_members m where m.email = a.email)
    and not exists (select 1 from auth.users u where lower(u.email) = a.email)
$$;

-- Whether the principal is the caller, or a group the caller is in: nobody changes their own access.
create or replace function public.sf_is_self(t public.sf_teams, principal text) returns boolean
language sql stable security definer set search_path = '' as $$
  select (principal = 'user:' || public.sf_address(t.id, (select auth.uid())))
    or (principal like 'group:%' and (select auth.uid()) in (select public.sf_principal_users(t.id, principal)))
$$;

-- Owners for good: one whose grant ends by itself would leave the team with nobody who can manage it.
create or replace function public.sf_owner_count(t uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select count(distinct u)::int from public.sf_bindings b, public.sf_principal_users(t, b.principal) u
  where b.team_id = t and b.role = 'Owner' and b.scope = 'team' and b.expires_at is null
$$;

-- A member's own grants go with the member, however the row went: removed, or with a deleted
-- account. Grants name people by address, and one left behind would be waiting for whoever has
-- that address next. The sessions they shared one by one go too: joining again shares none of them.
create or replace function public.sf_member_gone() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.sf_bindings where team_id = old.team_id and principal = 'user:' || old.email;
  delete from public.sf_shares h using public.sf_sessions s where h.team_id = old.team_id and s.id = h.session_id and s.owner_id = old.user_id;
  return null;
end $$;
drop trigger if exists sf_member_gone on public.sf_members;
create trigger sf_member_gone after delete on public.sf_members
  for each row execute function public.sf_member_gone();

-- And when the change that took members out is complete, however it was made (a deleted account
-- too), the team is still someone's. With nobody left in it, it goes, as when its last member
-- leaves. Its last Owner stays until someone else is one: without one nobody could manage it,
-- and nobody could leave it.
create or replace function public.sf_team_kept() returns trigger
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams;
begin
  select * into t from public.sf_teams where id = old.team_id;
  if t.id is null then return null; end if;
  -- One change to a team's people at a time (sf_log takes the same lock): of two Owners who go at once, the second is the last.
  perform pg_advisory_xact_lock(hashtext('sf_audit:' || t.id::text));
  if not exists (select 1 from public.sf_members where team_id = t.id and joined_at is not null) then
    perform set_config('sf.prune', 'on', true); -- its audit log goes with it
    perform public.sf_unlink_machines(t.id);
    delete from public.sf_teams where id = t.id;
    perform public.sf_forget_invites();
  elsif public.sf_owner_count(t.id) = 0 then
    raise exception 'sf_invalid: % is the last Owner of %; make someone else Owner first, or remove the team', old.email, t.name;
  end if;
  return null;
end $$;
drop trigger if exists sf_team_kept on public.sf_members;
create constraint trigger sf_team_kept after delete on public.sf_members
  deferrable initially deferred for each row execute function public.sf_team_kept();

-- sf team put team <name>: makes a team (you are its Owner) or changes its settings.
create or replace function public.sf_permission_team(team_name text, machine uuid, base text default null,
  mfa boolean default null, domain text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; me record; res text := 'sfn:' || team_name || ':team'; held timestamptz;
begin
  perform public.sf_check_machine(machine);
  select * into me from public.sf_me();
  -- Turned on from a sign-in without one, it would lock out whoever turned it on.
  if mfa and coalesce((select auth.jwt()) ->> 'aal', 'aal1') <> 'aal2' then
    raise exception 'sf_invalid: sign in with a second factor first; without one you could no longer manage the team';
  end if;
  if base in ('Owner', 'Admin', 'GroupAdmin', 'Billing') then raise exception 'sf_invalid: % is too much for every member', base; end if;
  if not exists (select 1 from public.sf_teams where name = team_name) then
    -- A new team has no roles of its own yet.
    if base is not null and base <> 'none' and not exists (select 1 from public.sf_builtin_roles() r where r.name = base) then
      raise exception 'sf_invalid: no role %', base;
    end if;
    if (select count(*) from public.sf_members where user_id = me.id) >= 20 then raise exception 'sf_invalid: 20 teams at most'; end if;
    insert into public.sf_teams (name, base_role, require_mfa, invite_domain) values (team_name, coalesce(base, 'Viewer'), coalesce(mfa, false), lower(domain)) returning * into t;
    insert into public.sf_members (team_id, email, user_id, invited_by, joined_at) values (t.id, me.email, me.id, me.id, now());
    insert into public.sf_bindings (team_id, principal, role, scope, granted_by) values (t.id, 'user:' || me.email, 'Owner', 'team', me.id);
    perform public.sf_compile(t.id);
    perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'create team'));
    return jsonb_build_object('created', true, 'team', t.name);
  end if;
  -- A name is one team's in the whole project, so making a second one fails. Someone outside the
  -- team is told only that, before anything that would say what the team has in it.
  if not exists (select 1 from public.sf_teams tt join public.sf_members m on m.team_id = tt.id
      where tt.name = team_name and m.user_id = me.id and m.joined_at is not null) then
    raise exception 'sf_invalid: the name % is taken; choose another', team_name;
  end if;
  t := public.sf_change_team(team_name);
  if public.sf_need(t, 'sf:ManagePolicies', res) is null then return public.sf_refusal('sf:ManagePolicies', res); end if;
  if base <> t.base_role and base <> 'none' then
    if not exists (select 1 from public.sf_builtin_roles() r where r.name = base) and not exists (select 1 from public.sf_roles r where r.team_id = t.id and r.name = base) then
      raise exception 'sf_invalid: no role %', base;
    end if;
    -- What nobody in the team may do is a guardrail's to say: that can't stop the team managing its own rules.
    if exists (select 1 from public.sf_role_statements(t.id, base) x where x.effect = 'Deny') then
      raise exception 'sf_invalid: % denies, and the base role only gives; sf team put policy forbids something for everyone', base;
    end if;
    -- The base role reaches every member, the caller too, and has no end: no more than they hold themselves, for good.
    held := public.sf_held_until(t, base, 'team');
    if held < 'infinity' then
      perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'DENY', jsonb_build_object('base_role', base, 'why', 'escalation'));
      return public.sf_refusal('sf:ManagePolicies', res, case when held = '-infinity' then base || ' has actions you don''t hold'
        else 'you hold what ' || base || ' gives only until ' || to_char(held at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') || ', and the base role has no end' end);
    end if;
  end if;
  update public.sf_teams set base_role = coalesce(base, base_role), require_mfa = coalesce(mfa, require_mfa),
    invite_domain = case when domain is null then invite_domain when domain = '' then null else lower(domain) end
    where id = t.id;
  perform public.sf_compile(t.id);
  perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'team settings', 'base', base, 'mfa', mfa, 'domain', domain));
  return jsonb_build_object('created', false, 'team', t.name);
end $$;

-- sf team rm team <name>: Owners only. Its sessions become personal again.
create or replace function public.sf_permission_team_rm(team_name text, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; owners uuid[]; res text;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':team';
  if not exists (select 1 from public.sf_grants g where g.user_id = (select auth.uid()) and g.team_id = t.id and g.sid = 'Owner' and g.scope = 'team' and (g.until is null or g.until > now())) then
    return public.sf_refusal('sf:ManageBilling', res, 'only an Owner removes a team');
  end if;
  -- And as for every other change to the team: with a second factor where it asks for one.
  if public.sf_need(t, 'sf:ManagePolicies', res) is null then
    return public.sf_refusal('sf:ManagePolicies', res, public.sf_authorize_for((select auth.uid()), 'sf:ManagePolicies', res) ->> 'sid');
  end if;
  owners := array(select user_id from public.sf_members where team_id = t.id and user_id is not null);
  perform set_config('sf.prune', 'on', true); -- its audit log goes with it
  perform public.sf_unlink_machines(t.id);
  delete from public.sf_teams where id = t.id;
  perform public.sf_forget_invites();
  perform public.sf_replace(owners);
  return jsonb_build_object('removed', t.name);
end $$;

-- sf team invite <email>: invites (Admins), or accepts your own invite (me).
create or replace function public.sf_permission_member(team_name text, who text, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; me record; m public.sf_members; addr text := lower(trim(who));
begin
  perform public.sf_check_machine(machine);
  select * into me from public.sf_me();
  if addr in ('me', me.email) then
    -- Their own membership, under whatever address they joined with, or else the invite to the address they have now.
    select mm.* into m from public.sf_members mm join public.sf_teams tt on tt.id = mm.team_id
      where tt.name = team_name and (mm.user_id = me.id or (mm.user_id is null and mm.email = me.email)) order by mm.user_id limit 1;
    if m.team_id is null or (m.joined_at is null and m.invited_at < now() - interval '7 days') then
      raise exception 'sf_not_found: no invite to % for %', team_name, me.email using errcode = 'P0002';
    end if;
    if m.joined_at is not null then return jsonb_build_object('joined', true, 'already', true); end if;
    -- As every change does (sf_change_team), before it touches a row: two at once would wait on each other.
    perform pg_advisory_xact_lock(hashtext('sf_audit:' || m.team_id::text));
    update public.sf_members set user_id = me.id, joined_at = now() where team_id = m.team_id and email = me.email and joined_at is null;
    if not found then raise exception 'sf_not_found: no invite to % for %', team_name, me.email using errcode = 'P0002'; end if;
    perform public.sf_compile(m.team_id);
    perform public.sf_replace(array[me.id]);
    perform public.sf_log(m.team_id, 'sf:ManageMembers', 'sfn:' || team_name || ':team', 'ALLOW', jsonb_build_object('change', 'joined', 'member', me.email));
    return jsonb_build_object('joined', true);
  end if;
  t := public.sf_change_team(team_name);
  if public.sf_need(t, 'sf:ManageMembers', 'sfn:' || t.name || ':team') is null then
    return public.sf_refusal('sf:ManageMembers', 'sfn:' || t.name || ':team');
  end if;
  if addr !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'sf_invalid: % is not an email address', who; end if;
  if t.invite_domain is not null and split_part(addr, '@', 2) <> t.invite_domain then
    raise exception 'sf_invalid: this team invites only @% addresses', t.invite_domain;
  end if;
  if (select count(*) from public.sf_members where team_id = t.id) >= 1000 then raise exception 'sf_invalid: 1000 members at most'; end if;
  insert into public.sf_members (team_id, email, invited_by) values (t.id, addr, me.id)
    on conflict (team_id, email) do update set invited_at = now(), invited_by = me.id where public.sf_members.joined_at is null;
  -- So they can make an account in this project (sign-up is closed to everyone else).
  insert into public.sf_allowed_emails (email, invited) values (addr, true) on conflict do nothing;
  perform public.sf_log(t.id, 'sf:ManageMembers', 'sfn:' || t.name || ':team', 'ALLOW', jsonb_build_object('change', 'invited', 'member', addr));
  return jsonb_build_object('invited', addr, 'until', now() + interval '7 days');
end $$;

-- sf team rm member <email>: removes someone, or yourself (me), in one step:
-- membership, groups, grants, their machines, and their sessions back to personal.
create or replace function public.sf_permission_member_rm(team_name text, who text, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; me record; m public.sf_members; addr text := lower(trim(who)); res text;
begin
  perform public.sf_check_machine(machine);
  select * into me from public.sf_me();
  -- Their own membership, under whatever address they joined with, or else the invite to the address they have now.
  select mm.* into m from public.sf_members mm join public.sf_teams tt on tt.id = mm.team_id
    where tt.name = team_name and (mm.user_id = me.id or (mm.user_id is null and mm.email = me.email)) order by mm.user_id limit 1;
  -- The address they have now may be another member's here, if they joined with an older one.
  if addr in ('me', m.email) or (addr = me.email and not exists (
      select 1 from public.sf_members mm join public.sf_teams tt on tt.id = mm.team_id where tt.name = team_name and mm.email = addr)) then
    -- Declining an invite, or leaving.
    if m.team_id is null then raise exception 'sf_not_found: no team %', team_name using errcode = 'P0002'; end if;
    perform pg_advisory_xact_lock(hashtext('sf_audit:' || m.team_id::text));
    select * into t from public.sf_teams where id = m.team_id;
    addr := m.email;
  else
    t := public.sf_change_team(team_name);
    res := 'sfn:' || t.name || ':team';
    if public.sf_need(t, 'sf:ManageMembers', res) is null then
      return public.sf_refusal('sf:ManageMembers', res);
    end if;
    select * into m from public.sf_members where team_id = t.id and email = addr;
    if m.team_id is null then raise exception 'sf_not_found: % is not in %', addr, team_name using errcode = 'P0002'; end if;
    -- Only an Owner removes an Owner.
    if exists (select 1 from public.sf_grants g where g.user_id = m.user_id and g.team_id = t.id and g.sid = 'Owner' and (g.until is null or g.until > now()))
      and not exists (select 1 from public.sf_grants g where g.user_id = me.id and g.team_id = t.id and g.sid = 'Owner' and g.scope = 'team' and (g.until is null or g.until > now())) then
      return public.sf_refusal('sf:ManageMembers', res, 'only an Owner removes an Owner');
    end if;
  end if;
  delete from public.sf_members where team_id = t.id and email = addr;
  if exists (select 1 from public.sf_members where team_id = t.id) and public.sf_owner_count(t.id) = 0 then
    raise exception 'sf_invalid: % is the last Owner of %; make someone else Owner first', addr, t.name;
  end if;
  perform public.sf_compile(t.id);
  if m.user_id is not null then
    perform public.sf_unlink_machines(t.id, m.user_id);
    perform public.sf_replace(array[m.user_id]);
  end if;
  perform public.sf_forget_invites();
  perform public.sf_log(t.id, 'sf:ManageMembers', 'sfn:' || t.name || ':team', 'ALLOW', jsonb_build_object('change', 'removed', 'member', addr));
  if not exists (select 1 from public.sf_members where team_id = t.id) then
    perform set_config('sf.prune', 'on', true);
    delete from public.sf_teams where id = t.id;
  end if;
  return jsonb_build_object('removed', addr);
end $$;

-- sf team put group <name> [--parent <group>] [--member a,b], and with remove_members
-- sf team rm group <name> --member a,b.
create or replace function public.sf_permission_group(team_name text, group_name text, machine uuid,
  parent text default null, add_members text[] default '{}', remove_members text[] default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; g public.sf_groups; res text; addr text; uid uuid; team_wide boolean;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  team_wide := exists (select 1 from public.sf_grants x where x.user_id = (select auth.uid()) and x.team_id = t.id and x.action = 'sf:ManageMembers' and x.scope = 'team' and (x.until is null or x.until > now()));
  select * into g from public.sf_groups where team_id = t.id and name = group_name;
  add_members := array(select lower(trim(a)) from unnest(add_members) a);
  remove_members := array(select lower(trim(a)) from unnest(remove_members) a);
  -- Nobody changes their own access: not by putting themself in or out of a group, and not by
  -- moving one they are in. Asked before anything changes, so the call is refused whole.
  if public.sf_address(t.id, (select auth.uid())) = any(add_members || remove_members)
    or (g.team_id is not null and parent is distinct from g.parent and parent is not null and public.sf_is_self(t, 'group:' || group_name)) then
    return public.sf_refusal('sf:ManageMembers', 'sfn:' || t.name || ':group/' || group_name, 'not your own groups');
  end if;
  if g.team_id is null or parent is distinct from g.parent and parent is not null then
    -- Making a group, or moving one: under a group you manage, or anywhere team-wide.
    res := 'sfn:' || t.name || case when parent is null then ':team' else ':group/' || parent end;
    if parent is not null and not exists (select 1 from public.sf_groups x where x.team_id = t.id and x.name = $4) then
      raise exception 'sf_not_found: no group %', parent using errcode = 'P0002';
    end if;
    if (g.team_id is not null and not team_wide) or public.sf_need(t, 'sf:ManageMembers', res) is null then
      return public.sf_refusal('sf:ManageMembers', res);
    end if;
    if not public.sf_can_fill(t, group_name) or not public.sf_can_fill(t, parent) then
      perform public.sf_log(t.id, 'sf:ManageMembers', res, 'DENY', jsonb_build_object('why', 'escalation'));
      return public.sf_refusal('sf:ManageMembers', res, 'that group is granted more than you hold, or for longer');
    end if;
    if parent is not null and parent in (select public.sf_group_tree(t.id, group_name)) then
      raise exception 'sf_invalid: % is inside %, so it can''t be its parent', parent, group_name;
    end if;
    -- With the groups under it: moved, they go down with it.
    if parent is not null and (select count(*) from public.sf_group_line(t.id, parent))
      + (select max((select count(*) from public.sf_group_line(t.id, x))) from public.sf_group_tree(t.id, group_name) x)
      - (select count(*) from public.sf_group_line(t.id, group_name)) >= 5 then
      raise exception 'sf_invalid: groups go 5 deep at most';
    end if;
    if g.team_id is null then
      if (select count(*) from public.sf_groups where team_id = t.id) >= 200 then raise exception 'sf_invalid: 200 groups at most'; end if;
      insert into public.sf_groups (team_id, name, parent) values (t.id, group_name, parent);
    else
      update public.sf_groups set parent = $4 where team_id = t.id and name = group_name;
    end if;
  end if;
  if cardinality(add_members) + cardinality(remove_members) > 0 then
    res := 'sfn:' || t.name || ':group/' || group_name;
    if public.sf_need(t, 'sf:ManageMembers', res) is null then return public.sf_refusal('sf:ManageMembers', res); end if;
    if not public.sf_can_fill(t, group_name) then
      perform public.sf_log(t.id, 'sf:ManageMembers', res, 'DENY', jsonb_build_object('why', 'escalation'));
      return public.sf_refusal('sf:ManageMembers', res, 'that group is granted more than you hold, or for longer');
    end if;
    foreach addr in array add_members || remove_members loop
      select user_id into uid from public.sf_members where team_id = t.id and email = addr and joined_at is not null;
      if uid is null then raise exception 'sf_not_found: % has not joined %', addr, t.name using errcode = 'P0002'; end if;
      if addr = any(add_members) then
        insert into public.sf_group_members (team_id, group_name, user_id) values (t.id, group_name, uid) on conflict do nothing;
      else
        delete from public.sf_group_members gm where gm.team_id = t.id and gm.group_name = $2 and gm.user_id = uid;
      end if;
    end loop;
  end if;
  if public.sf_owner_count(t.id) = 0 then raise exception 'sf_invalid: that would leave % without an Owner; make someone else Owner first', t.name; end if;
  perform public.sf_compile(t.id);
  perform public.sf_log(t.id, 'sf:ManageMembers', 'sfn:' || t.name || ':group/' || group_name, 'ALLOW',
    jsonb_build_object('change', 'group', 'parent', parent, 'add', add_members, 'remove', remove_members));
  return jsonb_build_object('group', group_name);
end $$;

create or replace function public.sf_permission_group_rm(team_name text, group_name text, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; g public.sf_groups; res text;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  select * into g from public.sf_groups where team_id = t.id and name = group_name;
  if g.team_id is null then raise exception 'sf_not_found: no group %', group_name using errcode = 'P0002'; end if;
  res := 'sfn:' || t.name || case when g.parent is null then ':team' else ':group/' || g.parent end;
  if public.sf_need(t, 'sf:ManageMembers', res) is null then return public.sf_refusal('sf:ManageMembers', res); end if;
  if public.sf_is_self(t, 'group:' || group_name) then return public.sf_refusal('sf:ManageMembers', res, 'not your own groups'); end if;
  if not public.sf_can_fill(t, group_name) then
    perform public.sf_log(t.id, 'sf:ManageMembers', res, 'DENY', jsonb_build_object('why', 'escalation'));
    return public.sf_refusal('sf:ManageMembers', res, 'that group is granted more than you hold, or for longer');
  end if;
  if exists (select 1 from public.sf_groups where team_id = t.id and parent = group_name) then
    raise exception 'sf_invalid: % has groups inside it; remove or move those first', group_name;
  end if;
  delete from public.sf_bindings where team_id = t.id and (principal = 'group:' || group_name or scope = 'group:' || group_name);
  delete from public.sf_groups where team_id = t.id and name = group_name;
  if public.sf_owner_count(t.id) = 0 then raise exception 'sf_invalid: that would leave % without an Owner; make someone else Owner first', t.name; end if;
  perform public.sf_compile(t.id);
  perform public.sf_log(t.id, 'sf:ManageMembers', 'sfn:' || t.name || ':group/' || group_name, 'ALLOW', jsonb_build_object('change', 'removed group'));
  return jsonb_build_object('removed', group_name);
end $$;

-- sf team put role <name> <file>: {"Role", "Description", "Extends": [...], "Actions": [...],
-- "Statement": [{"Effect", "Action", "Resource", "Condition"}, ...]}.
create or replace function public.sf_permission_role(team_name text, doc jsonb, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; res text; rname text := doc ->> 'Role'; acts text[]; ext text[]; p text; bad text; denied boolean; held timestamptz;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':role/' || coalesce(rname, '');
  if public.sf_need(t, 'sf:ManagePolicies', res) is null then return public.sf_refusal('sf:ManagePolicies', res); end if;
  if octet_length(doc::text) > 16384 then raise exception 'sf_invalid: a role is 16 KB at most'; end if;
  select string_agg(k, ', ') into bad from jsonb_object_keys(doc) k where k not in ('Role', 'Description', 'Extends', 'Actions', 'Statement');
  if bad is not null then raise exception 'sf_invalid: unknown field %; a role has Role, Description, Extends, Actions and Statement', bad; end if;
  if rname is null or rname !~ '^[a-z][a-z0-9-]{0,39}$' then
    raise exception 'sf_invalid: Role must be a lowercase name (letters, digits, -); capitalised names are built in';
  end if;
  if jsonb_typeof(coalesce(doc -> 'Actions', '[]')) <> 'array' or jsonb_typeof(coalesce(doc -> 'Extends', '[]')) <> 'array' then
    raise exception 'sf_invalid: Actions and Extends are lists';
  end if;
  acts := array(select jsonb_array_elements_text(coalesce(doc -> 'Actions', '[]')));
  ext := array(select jsonb_array_elements_text(coalesce(doc -> 'Extends', '[]')));
  perform public.sf_lint(doc -> 'Statement', false);
  if cardinality(acts) + cardinality(ext) + coalesce(jsonb_array_length(doc -> 'Statement'), 0) = 0 then
    raise exception 'sf_invalid: a role needs Actions, Extends or Statement';
  end if;
  -- No role locks its holders out of the team's rules, as no guardrail does.
  if exists (select 1 from public.sf_expand(doc -> 'Statement') e where e.effect = 'Deny' and e.action in ('sf:ManagePolicies', 'sf:ReadPermissions')) then
    raise exception 'sf_invalid: a role can''t deny sf:ManagePolicies or sf:ReadPermissions (nobody could change it back)';
  end if;
  foreach p in array acts loop
    if not exists (select 1 from unnest(public.sf_actions()) a where public.sf_glob(p, a)) then
      raise exception 'sf_invalid: no action matches %; sf team check lists them', p;
    end if;
  end loop;
  foreach p in array ext loop
    if p = rname then raise exception 'sf_invalid: a role can''t extend itself'; end if;
    if p = 'Owner' then raise exception 'sf_invalid: no role extends Owner'; end if;
    if not exists (select 1 from public.sf_builtin_roles() r where r.name = p) and not exists (select 1 from public.sf_roles where team_id = t.id and name = p) then
      raise exception 'sf_invalid: no role % to extend', p;
    end if;
  end loop;
  if (select count(*) from public.sf_roles where team_id = t.id and name <> rname) >= 100 then raise exception 'sf_invalid: 100 roles at most'; end if;
  denied := exists (select 1 from public.sf_role_statements(t.id, t.base_role) x where x.effect = 'Deny');
  insert into public.sf_roles (team_id, name, description, extends, actions, statements)
    values (t.id, rname, coalesce(doc ->> 'Description', ''), ext, acts, coalesce(doc -> 'Statement', '[]'))
    on conflict (team_id, name) do update set description = excluded.description, extends = excluded.extends, actions = excluded.actions,
      statements = excluded.statements, updated_at = now();
  -- No cycles, 5 deep at most.
  if exists (
    with recursive walk (name, path) as (
      select rname, array[rname]
      union all
      select x, w.path || x from walk w join public.sf_roles r on r.team_id = t.id and r.name = w.name, unnest(r.extends) x
      where not (x = any(w.path)) and cardinality(w.path) <= 6
    ) select 1 from walk w join public.sf_roles r on r.team_id = t.id and r.name = w.name, unnest(r.extends) x where x = any(w.path)
  ) then raise exception 'sf_invalid: % would extend itself through another role', rname; end if;
  if exists (
    with recursive walk (name, depth) as (
      select rname, 1 union all
      select x, w.depth + 1 from walk w join public.sf_roles r on r.team_id = t.id and r.name = w.name, unnest(r.extends) x where w.depth <= 6
    ) select 1 from walk where depth > 5
  ) then raise exception 'sf_invalid: roles extend 5 deep at most'; end if;
  -- Nobody writes a role with more than they hold themselves, for good: it could be granted back
  -- to them, and it reaches whoever has it for as long as they do.
  held := public.sf_held_until(t, rname, 'team');
  if held < 'infinity' then
    raise exception 'sf_denied: %', case when held = '-infinity' then rname || ' would hold actions you don''t have'
      else 'you hold what ' || rname || ' would give only until ' || to_char(held at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') || ', and a role has no end' end
      using errcode = '42501';
  end if;
  -- The base role only gives: what nobody in the team may do is a guardrail's to say.
  if not denied and exists (select 1 from public.sf_role_statements(t.id, t.base_role) x where x.effect = 'Deny') then
    raise exception 'sf_invalid: every member has % through the base role, which can''t deny; sf team put policy forbids something for everyone', rname;
  end if;
  perform public.sf_compile(t.id);
  perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'role', 'role', doc));
  return jsonb_build_object('role', rname,
    'actions', coalesce((select jsonb_agg(distinct x.action order by x.action) from public.sf_role_statements(t.id, rname) x where x.effect = 'Allow'), '[]'),
    'denies', coalesce((select jsonb_agg(distinct x.action order by x.action) from public.sf_role_statements(t.id, rname) x where x.effect = 'Deny'), '[]'));
end $$;

create or replace function public.sf_permission_role_rm(team_name text, role_name text, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; res text; used text;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':role/' || role_name;
  if public.sf_need(t, 'sf:ManagePolicies', res) is null then return public.sf_refusal('sf:ManagePolicies', res); end if;
  if not exists (select 1 from public.sf_roles where team_id = t.id and name = role_name) then
    raise exception 'sf_not_found: no role % (built-in roles can''t be removed)', role_name using errcode = 'P0002';
  end if;
  select string_agg(name, ', ') into used from public.sf_roles where team_id = t.id and role_name = any(extends);
  if used is not null then raise exception 'sf_invalid: % extends it', used; end if;
  if exists (select 1 from public.sf_bindings where team_id = t.id and role = role_name) or (select base_role from public.sf_teams where id = t.id) = role_name then
    raise exception 'sf_invalid: % is still granted; sf team --who shows where', role_name;
  end if;
  delete from public.sf_roles where team_id = t.id and name = role_name;
  perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'removed role'));
  return jsonb_build_object('removed', role_name);
end $$;

-- Whether the caller may change which sessions a project that is there covers. A grant on a project covers whatever
-- its patterns take in, and what one project lets go another may take, so changing them is giving that much: only
-- someone who holds every role granted on a project does.
create or replace function public.sf_can_cover(t public.sf_teams) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (
    select 1 from public.sf_bindings b
    where b.team_id = t.id and b.scope like 'project:%' and (b.expires_at is null or b.expires_at > now())
      and public.sf_held_until(t, b.role, 'team') < coalesce(b.expires_at, 'infinity'))
$$;

-- sf team put project <name> --repo <pattern> --machine <pattern>
create or replace function public.sf_permission_project(team_name text, project_name text, machine uuid,
  repos text[] default '{}', machines text[] default '{}') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; res text; n integer;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':project/' || project_name;
  if public.sf_need(t, 'sf:ManagePolicies', 'sfn:' || t.name || ':team') is null then return public.sf_refusal('sf:ManagePolicies', res); end if;
  if exists (select 1 from unnest(repos || machines) x where x !~ '[^*?/\\]' or length(x) > 200) then
    raise exception 'sf_invalid: a pattern needs a name in it, not only wildcards, and 200 characters at most';
  end if;
  if exists (select 1 from public.sf_projects where team_id = t.id and name = project_name) and not public.sf_can_cover(t) then
    return public.sf_refusal('sf:ManagePolicies', res, 'someone has a role on a project that you don''t have on the whole team');
  end if;
  if (select count(*) from public.sf_projects where team_id = t.id and name <> project_name) >= 100 then raise exception 'sf_invalid: 100 projects at most'; end if;
  insert into public.sf_projects (team_id, name, repos, machines) values (t.id, project_name, repos, machines)
    on conflict (team_id, name) do update set repos = excluded.repos, machines = excluded.machines, updated_at = now();
  perform public.sf_replace(array(select user_id from public.sf_members where team_id = t.id and user_id is not null));
  select count(*) into n from public.sf_sessions where team_id = t.id and project = project_name and deleted_at is null;
  perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'project', 'repos', repos, 'machines', machines));
  return jsonb_build_object('project', project_name, 'sessions', n);
end $$;

create or replace function public.sf_permission_project_rm(team_name text, project_name text, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; res text;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':project/' || project_name;
  if public.sf_need(t, 'sf:ManagePolicies', 'sfn:' || t.name || ':team') is null then return public.sf_refusal('sf:ManagePolicies', res); end if;
  if not exists (select 1 from public.sf_projects where team_id = t.id and name = project_name) then
    raise exception 'sf_not_found: no project %', project_name using errcode = 'P0002';
  end if;
  if not public.sf_can_cover(t) then
    return public.sf_refusal('sf:ManagePolicies', res, 'someone has a role on a project that you don''t have on the whole team');
  end if;
  delete from public.sf_bindings where team_id = t.id and scope = 'project:' || project_name;
  delete from public.sf_projects where team_id = t.id and name = project_name;
  perform public.sf_compile(t.id);
  perform public.sf_replace(array(select user_id from public.sf_members where team_id = t.id and user_id is not null));
  perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'removed project'));
  return jsonb_build_object('removed', project_name);
end $$;

-- sf team grant|revoke <who> <role> --on <scope>. who: an email or group:<name>.
-- Allowed when you manage that person or group (team-wide, or as admin of a group
-- above them), it isn't you or a group you're in, and you hold every action of the
-- role there yourself, for at least as long as you give it.
-- until: the grant ends by itself then (just-in-time access).
create or replace function public.sf_permission_grant(team_name text, who text, role_name text, on_scope text, machine uuid,
  undo boolean default false, until timestamptz default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; pr text; res text; act text := 'sf:ManageMembers'; n integer; held timestamptz;
begin
  if until is not null and (until <= now() or until > now() + interval '1 year') then
    raise exception 'sf_invalid: --until is a time in the next year';
  end if;
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  pr := case when who like 'group:%' then who else 'user:' || lower(trim(who)) end;
  res := 'sfn:' || t.name || ':' || case when on_scope = 'team' then 'team' else replace(on_scope, ':', '/') end;
  if pr like 'user:%' and not exists (select 1 from public.sf_members where team_id = t.id and email = substr(pr, 6)) then
    raise exception 'sf_not_found: % is not in % (sf team invite adds them)', substr(pr, 6), t.name using errcode = 'P0002';
  end if;
  if pr like 'group:%' and not exists (select 1 from public.sf_groups where team_id = t.id and name = substr(pr, 7)) then
    raise exception 'sf_not_found: no group %', substr(pr, 7) using errcode = 'P0002';
  end if;
  if on_scope <> 'team' and not (
    (on_scope like 'project:%' and exists (select 1 from public.sf_projects where team_id = t.id and name = substr(on_scope, 9)))
    or (on_scope like 'group:%' and exists (select 1 from public.sf_groups where team_id = t.id and name = substr(on_scope, 7)))) then
    raise exception 'sf_not_found: no % (scopes: team, project:<name>, group:<name>)', on_scope using errcode = 'P0002';
  end if;
  if not exists (select 1 from public.sf_builtin_roles() r where r.name = role_name) and not exists (select 1 from public.sf_roles where team_id = t.id and name = role_name) then
    raise exception 'sf_not_found: no role %', role_name using errcode = 'P0002';
  end if;
  if role_name = 'GroupAdmin' and on_scope not like 'group:%' then raise exception 'sf_invalid: GroupAdmin is granted on a group (--on group:<name>)'; end if;
  if not public.sf_manages(t, pr) then
    perform public.sf_log(t.id, act, res, 'DENY', jsonb_build_object('who', pr, 'role', role_name));
    return public.sf_refusal(act, res, case when public.sf_authorize_for((select auth.uid()), act, 'sfn:' || t.name || ':team') ->> 'sid' = 'RequireMFA'
      then 'RequireMFA' else 'you don''t manage ' || who end);
  end if;
  if public.sf_is_self(t, pr) then
    perform public.sf_log(t.id, act, res, 'DENY', jsonb_build_object('who', pr, 'role', role_name, 'why', 'self'));
    return public.sf_refusal(act, res, 'nobody changes their own access; ask another admin');
  end if;
  held := public.sf_held_until(t, role_name, on_scope);
  if held = '-infinity' then
    perform public.sf_log(t.id, act, res, 'DENY', jsonb_build_object('who', pr, 'role', role_name, 'why', 'escalation'));
    return public.sf_refusal(act, res, role_name || ' has actions you don''t hold there');
  end if;
  -- What is given ends no later than the giver's own: a grant that ends can't be handed on without an end.
  if not undo and held < coalesce($7, 'infinity') then
    perform public.sf_log(t.id, act, res, 'DENY', jsonb_build_object('who', pr, 'role', role_name, 'why', 'outlasts'));
    return public.sf_refusal(act, res, 'you hold ' || role_name || ' there only until ' || to_char(held at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      || '; add --until with that time or an earlier one');
  end if;
  if undo then
    delete from public.sf_bindings b where b.team_id = t.id and b.principal = pr and b.role = role_name and b.scope = on_scope;
    get diagnostics n = row_count;
    if n = 0 then raise exception 'sf_not_found: % doesn''t have % on %', who, role_name, on_scope using errcode = 'P0002'; end if;
  else
    if (select count(*) from public.sf_bindings where team_id = t.id) >= 5000 then raise exception 'sf_invalid: 5000 grants at most'; end if;
    insert into public.sf_bindings (team_id, principal, role, scope, granted_by, expires_at) values (t.id, pr, role_name, on_scope, (select auth.uid()), $7)
      on conflict (team_id, principal, role, scope) do update set expires_at = excluded.expires_at, granted_by = excluded.granted_by;
  end if;
  -- Taken away, or given an end.
  if public.sf_owner_count(t.id) = 0 then raise exception 'sf_invalid: that is the last Owner of %', t.name; end if;
  perform public.sf_compile(t.id);
  perform public.sf_log(t.id, act, res, 'ALLOW', jsonb_build_object('change', case when undo then 'revoke' else 'grant' end, 'who', pr, 'role', role_name, 'until', $7));
  return jsonb_build_object(case when undo then 'revoked' else 'granted' end, role_name, 'who', who, 'on', on_scope)
    || case when $7 is not null and not undo then jsonb_build_object('until', $7) else '{}' end;
end $$;

-- sf team check [--as <email>] <action> <resource>
create or replace function public.sf_permission_check(act text, res text, as_email text default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare who uuid := (select auth.uid()); t public.sf_teams; tname text := substring(res from '^sfn:([a-z0-9-]+):');
begin
  perform public.sf_check_signin();
  if as_email is not null and lower(as_email) <> (select email from public.sf_me()) then
    t := public.sf_my_team(tname);
    -- The address they joined with is still them, whatever their account's is now.
    if lower(as_email) is distinct from public.sf_address(t.id, who) then
      if (public.sf_authorize_for(who, 'sf:ReadPermissions', 'sfn:' || t.name || ':team')) ->> 'decision' <> 'ALLOW' then
        return public.sf_refusal('sf:ReadPermissions', 'sfn:' || t.name || ':team');
      end if;
      select user_id into who from public.sf_members where team_id = t.id and email = lower(as_email) and joined_at is not null;
      if who is null then raise exception 'sf_not_found: % has not joined %', as_email, t.name using errcode = 'P0002'; end if;
    end if;
  end if;
  return public.sf_authorize_for(who, act, res) || jsonb_build_object('action', act, 'resource', res);
end $$;

-- Whether the caller sees all of a team's access: with sf:ReadPermissions on the team, or as the
-- admin of one of its groups. Everyone else sees their own part of it. A token made for less
-- sees no more than that.
create or replace function public.sf_reads_team(t public.sf_teams) returns boolean
language sql stable security definer set search_path = '' as $$
  select d.d ->> 'decision' = 'ALLOW' or (d.d ->> 'sid' is distinct from 'TokenScope' and exists (
    select 1 from public.sf_grants g where g.user_id = (select auth.uid()) and g.team_id = t.id and g.action = 'sf:ReadPermissions'
      and (g.until is null or g.until > now())))
  from (select public.sf_authorize_for((select auth.uid()), 'sf:ReadPermissions', 'sfn:' || t.name || ':team') as d) d
$$;

-- sf team: your teams and invites; for one team, what you may see of it. Without
-- sf:ReadPermissions that is your own part: your grants and the roles they name, the folders
-- the team shares (they say which of your own sessions are the team's) and the sessions in
-- them that you can see. Not who else is in it, the other roles, or the guardrails.
create or replace function public.sf_permission_ls(team_name text default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare me record; t public.sf_teams; see_all boolean; held text[];
begin
  perform public.sf_check_signin();
  select * into me from public.sf_me();
  if team_name is null then
    return jsonb_build_object(
      'teams', coalesce((select jsonb_agg(jsonb_build_object('team', tt.name, 'joined', m.joined_at, 'base_role', tt.base_role,
        'roles', (select jsonb_agg(distinct g.sid) from public.sf_grants g where g.team_id = tt.id and g.user_id = me.id)) order by tt.name)
        from public.sf_members m join public.sf_teams tt on tt.id = m.team_id where m.user_id = me.id and m.joined_at is not null), '[]'),
      'invites', coalesce((select jsonb_agg(jsonb_build_object('team', tt.name, 'until', m.invited_at + interval '7 days'))
        from public.sf_members m join public.sf_teams tt on tt.id = m.team_id
        where m.email = me.email and m.joined_at is null and m.invited_at > now() - interval '7 days'), '[]'));
  end if;
  t := public.sf_my_team(team_name);
  see_all := public.sf_reads_team(t);
  -- The roles the caller has, and those these extend.
  held := array(
    with recursive mine (name, depth) as (
      select b.role, 1 from public.sf_bindings b
      where b.team_id = t.id and (b.expires_at is null or b.expires_at > now()) and me.id in (select public.sf_principal_users(t.id, b.principal))
      union select t.base_role, 1
      union select x, m.depth + 1 from mine m join public.sf_roles r on r.team_id = t.id and r.name = m.name, unnest(r.extends) x where m.depth < 5
    ) select name from mine);
  return jsonb_build_object(
    'team', t.name, 'base_role', t.base_role, 'require_mfa', t.require_mfa, 'invite_domain', t.invite_domain, 'full', see_all,
    'members', case when see_all then coalesce((select jsonb_agg(jsonb_build_object('email', m.email, 'joined', m.joined_at,
        'groups', (select jsonb_agg(gm.group_name order by gm.group_name) from public.sf_group_members gm where gm.team_id = t.id and gm.user_id = m.user_id)) order by m.email)
      from public.sf_members m where m.team_id = t.id and (m.joined_at is not null or m.invited_at > now() - interval '7 days')), '[]') end,
    'groups', case when see_all then coalesce((select jsonb_agg(jsonb_build_object('name', g.name, 'parent', g.parent) order by g.name) from public.sf_groups g where g.team_id = t.id), '[]') end,
    'roles', coalesce((select jsonb_agg(jsonb_build_object('name', r.name, 'description', r.description, 'builtin', r.builtin, 'extends', r.extends, 'actions', r.actions)
        || case when jsonb_array_length(r.statements) > 0 then jsonb_build_object('statement', r.statements) else '{}' end order by r.builtin desc, r.name)
      from (select name, description, true as builtin, extends, actions, '[]'::jsonb as statements from public.sf_builtin_roles()
            union all select name, description, false, extends, actions, statements from public.sf_roles where team_id = t.id and (see_all or name = any(held))) r), '[]'),
    'policies', case when see_all then coalesce((select jsonb_agg(jsonb_build_object('name', p.name, 'description', p.description, 'statement', p.statements) order by p.name)
      from public.sf_policies p where p.team_id = t.id), '[]') end,
    'machines', coalesce((select jsonb_agg(jsonb_build_object('name', m.name, 'owner', public.sf_address(t.id, m.owner_id),
        'commands', m.team_commands, 'start', m.team_start) order by m.name)
      from public.sf_machines m where m.team_id = t.id and m.revoked_at is null
        and (m.owner_id = me.id or m.id in (select public.sf_team_machines()))), '[]'),
    'projects', coalesce((select jsonb_agg(jsonb_build_object('name', p.name, 'repos', p.repos, 'machines', p.machines, 'sessions', coalesce(n.n, 0)) order by p.name)
      from public.sf_projects p left join (
        select s.project, count(*) as n from public.sf_sessions s
        where s.team_id = t.id and s.deleted_at is null
          and (see_all or s.owner_id = me.id or s.id in (select public.sf_team_sessions('sf:ListSessions')))
        group by s.project) n on n.project = p.name
      where p.team_id = t.id), '[]'),
    -- The caller's own that they shared one by one; the others' are in sf ls like every team session.
    'shared', coalesce((select jsonb_agg(jsonb_build_object('session', s.id, 'title', case when s.meta like 'p1.%' then public.sf_json(s.meta) ->> 'title' end) order by s.updated_at desc)
      from public.sf_shares h join public.sf_sessions s on s.id = h.session_id
      where h.team_id = t.id and s.owner_id = me.id and s.deleted_at is null), '[]'),
    'grants', coalesce((select jsonb_agg(jsonb_build_object('who', b.principal, 'role', b.role, 'on', b.scope, 'since', b.created_at)
        || case when b.expires_at is not null then jsonb_build_object('until', b.expires_at) else '{}' end order by b.scope, b.principal, b.role)
      from public.sf_bindings b where b.team_id = t.id and (b.expires_at is null or b.expires_at > now())
        and (see_all or me.id in (select public.sf_principal_users(t.id, b.principal)))), '[]'));
end $$;

-- sf team log: the team's audit log, newest first.
create or replace function public.sf_permission_log(team_name text, n integer default 50)
returns table (id bigint, at timestamptz, actor text, action text, resource text, decision text, detail jsonb, hash text)
language plpgsql stable security definer set search_path = '' as $$
declare t public.sf_teams := public.sf_my_team(team_name);
begin
  if (public.sf_authorize_for((select auth.uid()), 'sf:ReadAudit', 'sfn:' || t.name || ':audit')) ->> 'decision' <> 'ALLOW' then
    raise exception 'sf_denied: Not allowed: sf:ReadAudit on sfn:%:audit.', t.name using errcode = '42501';
  end if;
  return query select a.id, a.at, coalesce((select lower(u.email) from auth.users u where u.id = a.actor), a.actor::text), a.action, a.resource, a.decision, a.detail, a.hash
    from public.sf_audit a where a.team_id = t.id order by a.id desc limit least(greatest(n, 1), 1000);
end $$;

-- Names for what a caller sees of others: their teams, and the people in them whose sessions
-- they may list, or everyone in a team whose access they may read.
create or replace function public.sf_directory() returns jsonb
language sql stable security definer set search_path = '' as $$
  with mine as materialized (
    select t.id, t.name, me.user_id, public.sf_reads_team(t) as whole
    from public.sf_teams t join public.sf_members me on me.team_id = t.id
    where me.user_id = (select auth.uid()) and me.joined_at is not null and (select public.sf_session_live())
  ), seen as materialized (
    select mine.id as team_id, mine.user_id from mine
    union
    select r.team, r.owner from public.sf_team_reach('sf:ListSessions') r
    where exists (select 1 from mine where not mine.whole)
  )
  select jsonb_build_object(
    'people', coalesce((select jsonb_object_agg(x.user_id, x.email) from (
      select distinct on (o.user_id) o.user_id, o.email from mine join public.sf_members o on o.team_id = mine.id
      where o.joined_at is not null and (mine.whole or (o.team_id, o.user_id) in (select team_id, user_id from seen))
      order by o.user_id, o.email) x), '{}'),
    'teams', coalesce((select jsonb_object_agg(mine.id, mine.name) from mine), '{}'))
$$;

do $$
declare f text;
begin
  -- Internal pieces: nobody calls them through the API.
  foreach f in array array['sf_compile(uuid)', 'sf_session_place(uuid, text, uuid)', 'sf_place_session()', 'sf_place(text[])', 'sf_place_changed()', 'sf_replace(uuid[], uuid)',
    'sf_audit_chain()', 'sf_prune_audit()', 'sf_log(uuid, text, text, text, jsonb)', 'sf_authorize_for(uuid, text, text, jsonb)',
    'sf_me()', 'sf_my_team(text)', 'sf_change_team(text)', 'sf_check_machine(uuid)', 'sf_need(public.sf_teams, text, text)', 'sf_held_until(public.sf_teams, text, text)',
    'sf_address(uuid, uuid)', 'sf_session_keys(text, text, text, text, text, text, text, text)', 'sf_can_fill(public.sf_teams, text)', 'sf_can_cover(public.sf_teams)', 'sf_reads_team(public.sf_teams)',
    'sf_manages(public.sf_teams, text)', 'sf_unlink_machines(uuid, uuid)', 'sf_forget_invites()', 'sf_machine_renamed()', 'sf_is_self(public.sf_teams, text)', 'sf_owner_count(uuid)', 'sf_role_actions(uuid, text)',
    'sf_member_gone()', 'sf_team_kept()',
    'sf_group_tree(uuid, text)', 'sf_group_line(uuid, text)', 'sf_principal_users(uuid, text)', 'sf_refusal(text, text, text)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
  end loop;
  -- The policies' lookups, and what sf team and sf-api call.
  foreach f in array array['sf_actions()', 'sf_builtin_roles()', 'sf_glob(text, text)', 'sf_scopes(text)', 'sf_team_sessions(text)', 'sf_team_machines()',
    'sf_permission_team(text, uuid, text, boolean, text)', 'sf_permission_team_rm(text, uuid)', 'sf_permission_member(text, text, uuid)',
    'sf_permission_member_rm(text, text, uuid)', 'sf_permission_group(text, text, uuid, text, text[], text[])',
    'sf_permission_group_rm(text, text, uuid)', 'sf_permission_role(text, jsonb, uuid)', 'sf_permission_role_rm(text, text, uuid)',
    'sf_permission_session(text, text, uuid, boolean)', 'sf_permission_project(text, text, uuid, text[], text[])', 'sf_permission_project_rm(text, text, uuid)',
    'sf_permission_grant(text, text, text, text, uuid, boolean, timestamptz)', 'sf_permission_check(text, text, text)',
    'sf_permission_ls(text)', 'sf_permission_log(text, integer)', 'sf_directory()'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- ---- Guardrails, machines, unused access ----

-- sf team put policy <name> <file>: {"Policy", "Description", "Statement": [Deny statements]}.
create or replace function public.sf_permission_policy(team_name text, doc jsonb, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; res text; pname text := doc ->> 'Policy'; bad text;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':team';
  if public.sf_need(t, 'sf:ManagePolicies', res) is null then return public.sf_refusal('sf:ManagePolicies', res); end if;
  if octet_length(doc::text) > 16384 then raise exception 'sf_invalid: a policy is 16 KB at most'; end if;
  select string_agg(k, ', ') into bad from jsonb_object_keys(doc) k where k not in ('Policy', 'Description', 'Statement');
  if bad is not null then raise exception 'sf_invalid: unknown field %; a policy has Policy, Description and Statement', bad; end if;
  if pname is null or pname !~ '^[a-z][a-z0-9-]{0,39}$' then raise exception 'sf_invalid: Policy must be a lowercase name (letters, digits, -)'; end if;
  perform public.sf_lint(doc -> 'Statement', true);
  if coalesce(jsonb_array_length(doc -> 'Statement'), 0) = 0 then raise exception 'sf_invalid: a policy needs Statement'; end if;
  -- No guardrail locks the team out of changing its guardrails.
  if exists (select 1 from public.sf_expand(doc -> 'Statement') e where e.action in ('sf:ManagePolicies', 'sf:ReadPermissions')) then
    raise exception 'sf_invalid: a guardrail can''t deny sf:ManagePolicies or sf:ReadPermissions (nobody could change it back)';
  end if;
  if (select count(*) from public.sf_policies where team_id = t.id and name <> pname) >= 50 then raise exception 'sf_invalid: 50 policies at most'; end if;
  insert into public.sf_policies (team_id, name, description, statements) values (t.id, pname, coalesce(doc ->> 'Description', ''), doc -> 'Statement')
    on conflict (team_id, name) do update set description = excluded.description, statements = excluded.statements, updated_at = now();
  perform public.sf_compile(t.id);
  perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'policy', 'policy', doc));
  return jsonb_build_object('policy', pname, 'denies', (select jsonb_agg(distinct e.action) from public.sf_expand(doc -> 'Statement') e));
end $$;

create or replace function public.sf_permission_policy_rm(team_name text, policy_name text, machine uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; res text;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':team';
  if public.sf_need(t, 'sf:ManagePolicies', res) is null then return public.sf_refusal('sf:ManagePolicies', res); end if;
  delete from public.sf_policies where team_id = t.id and name = policy_name;
  if not found then raise exception 'sf_not_found: no policy %', policy_name using errcode = 'P0002'; end if;
  perform public.sf_compile(t.id);
  perform public.sf_log(t.id, 'sf:ManagePolicies', res, 'ALLOW', jsonb_build_object('change', 'removed policy', 'policy', policy_name));
  return jsonb_build_object('removed', policy_name);
end $$;

-- Machines' team settings change only through sf team (audited), never by a plain
-- update. Each change gives the row a new team_offer, and nothing else sets one: a write
-- of that column is undone here. So an offer made again after it was taken back, or on a
-- row deleted and put back, is never the one a machine agreed to (remote.json), and the
-- sign-in alone can't bring one back.
create or replace function public.sf_machine_guard() returns trigger
language plpgsql set search_path = '' as $$
declare was public.sf_machines;
begin
  if tg_op = 'UPDATE' then was := old; end if;
  if (new.team_id, new.team_commands, new.team_start)
    is not distinct from (was.team_id, coalesce(was.team_commands, false), coalesce(was.team_start, false)) then
    new.team_offer := was.team_offer;
    return new;
  end if;
  if current_setting('sf.vouch', true) is distinct from 'on' then
    raise exception 'a machine''s team settings change with sf team put machine';
  end if;
  new.team_offer := gen_random_uuid();
  return new;
end $$;
drop trigger if exists sf_machine_guard on public.sf_machines;
create trigger sf_machine_guard before insert or update on public.sf_machines
  for each row execute function public.sf_machine_guard();

-- sf team put machine <name> [--commands on|off] [--start on|off]: one of
-- your machines joins the team (its sessions become the team's), and what its
-- owner offers teammates with the grant there: what the call says, and nothing it
-- leaves out. Which machines are the team's is for those who hold sf:ManageMachine.
-- join false (sf team rm machine) takes it out again, with both offers, and
-- needs nothing: a machine is always its owner's to take back.
-- The answer names the machine, the team and the offer (team_offer), which sf
-- carries to the machine itself with the owner's keys: nothing here makes a
-- machine take a teammate's command.
create or replace function public.sf_permission_machine(team_name text, machine_name text, machine uuid,
  join_team boolean default true, commands boolean default false, start boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare t public.sf_teams; m public.sf_machines; res text;
begin
  perform public.sf_check_machine(machine);
  t := public.sf_change_team(team_name);
  res := 'sfn:' || t.name || ':team';
  if join_team then
    if public.sf_need(t, 'sf:ManageMachine', res) is null then return public.sf_refusal('sf:ManageMachine', res); end if;
  end if;
  -- Names are not unique. Never share a machine's sessions by guessing.
  begin
    select * into strict m from public.sf_machines
      where owner_id = (select auth.uid()) and lower(name) = lower(machine_name) and revoked_at is null;
  exception
    when no_data_found then
      raise exception 'sf_not_found: none of your machines is called % (sf machines lists them)', machine_name using errcode = 'P0002';
    when too_many_rows then
      raise exception 'sf_invalid: more than one machine is called %. Run sf machines rename <name> on one of them first.', machine_name;
  end;
  if m.team_id is not null and m.team_id <> t.id then
    raise exception 'sf_invalid: % is in another team; sf team rm machine there first', m.name;
  end if;
  if not join_team and m.team_id is null then raise exception 'sf_not_found: % is not in %', m.name, t.name using errcode = 'P0002'; end if;
  perform set_config('sf.vouch', 'on', true);
  update public.sf_machines set team_id = case when join_team then t.id end,
    team_commands = join_team and coalesce(commands, false),
    team_start = join_team and coalesce(start, false)
    where id = m.id returning * into m;
  perform set_config('sf.vouch', 'off', true);
  perform public.sf_replace(array[(select auth.uid())]);
  perform public.sf_log(t.id, 'sf:ManageMachine', res, 'ALLOW', jsonb_build_object('change', case when join_team then 'machine' else 'machine left' end,
    'machine', m.name, 'commands', m.team_commands, 'start', m.team_start));
  return jsonb_build_object('machine', m.name, 'machine_id', m.id, 'team', case when join_team then t.name end, 'team_id', m.team_id,
    'offer', m.team_offer, 'commands', m.team_commands, 'start', m.team_start,
    'sessions', (select count(*) from public.sf_sessions where machine_id = m.id and team_id = t.id and deleted_at is null));
end $$;

-- sf team --unused <days>: members with grants who haven't used sf
-- (no machine seen, nothing done in the team) for that long, to take back.
create or replace function public.sf_permission_unused(team_name text, days integer default 90) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t public.sf_teams := public.sf_my_team(team_name);
begin
  if (public.sf_authorize_for((select auth.uid()), 'sf:ReadPermissions', 'sfn:' || t.name || ':team')) ->> 'decision' <> 'ALLOW' then
    raise exception 'sf_denied: Not allowed: sf:ReadPermissions on sfn:%:team.', t.name using errcode = '42501';
  end if;
  return coalesce((select jsonb_agg(x order by x ->> 'email') from (
    select jsonb_build_object('email', m.email, 'last_active', a.at,
      'grants', (select jsonb_agg(jsonb_build_object('role', b.role, 'on', b.scope)) from public.sf_bindings b where b.team_id = t.id and b.principal = 'user:' || m.email)) as x
    from public.sf_members m
    left join lateral (select greatest((select max(last_seen) from public.sf_machines where owner_id = m.user_id and revoked_at is null),
      (select max(at) from public.sf_audit where team_id = t.id and actor = m.user_id and detail ->> 'change' is distinct from 'joined'), m.joined_at) as at) a on true
    where m.team_id = t.id and m.joined_at is not null and (a.at is null or a.at < now() - make_interval(days => greatest(days, 1)))
      and exists (select 1 from public.sf_bindings b where b.team_id = t.id and b.principal = 'user:' || m.email)) y), '[]');
end $$;

-- ---- Commands to a teammate's session ----
--
-- They don't share a content key, so a command to someone else's machine is
-- sealed to that machine's seal_key and signed by the sender's device key,
-- and goes in only through sf_team_command, which checks the grant (sf:SendMessage,
-- sf:Approve, sf:StopSession, sf:AttachSession; sf:StartSession on a team
-- machine), what the machine's owner offers the team, and logs it. The row is
-- the target owner's; sender_owner is who sent it, and lets them read its answer.
-- The target asks sf_command_sender who that is (checking again, in case access
-- was taken away since), checks the signature and that the plain kind and
-- session match the sealed ones, and takes it only if it agreed to that offer
-- itself (remote.json, written with its owner's keys) and has sf remote on.

create index if not exists sf_commands_sent on public.sf_commands (sender_owner) where sender_owner is not null;
create policy sf_sent on public.sf_commands for select to authenticated using (sender_owner = (select auth.uid()));
-- And take it back while it still waits, as they can one for a machine of their own (sf_drop).
create policy sf_unsend on public.sf_commands for delete to authenticated using (sender_owner = (select auth.uid()) and status = 'queued');

create or replace function public.sf_command_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.sender_owner is not null and current_setting('sf.vouch', true) is distinct from 'on' then
      raise exception 'commands to a teammate''s machine go through sf_team_command';
    end if;
  elsif old.sender_owner is not null or new.sender_owner is not null then
    if (new.owner_id, new.sender_owner, new.kind, new.session_id, new.body, new.sig, new.target_machine, new.sender_machine)
      is distinct from (old.owner_id, old.sender_owner, old.kind, old.session_id, old.body, old.sig, old.target_machine, old.sender_machine) then
      raise exception 'only the answer to a teammate''s command changes';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists sf_command_guard on public.sf_commands;
create trigger sf_command_guard before insert or update on public.sf_commands
  for each row execute function public.sf_command_guard();

-- The action each kind of command needs.
create or replace function public.sf_command_action(kind text) returns text
language sql immutable set search_path = '' as $$
  select case kind when 'send' then 'sf:SendMessage' when 'answer' then 'sf:Approve' when 'stop' then 'sf:StopSession'
    when 'attach' then 'sf:AttachSession' when 'start' then 'sf:StartSession' end
$$;

-- Whether this person may send this kind of command to this machine and
-- session now: the team it is through if so, else why not (error, or not_found for what they may not know of).
create or replace function public.sf_command_check(who uuid, kind text, target uuid, session text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare m public.sf_machines; s public.sf_sessions; act text := public.sf_command_action(kind); tname text; d jsonb;
begin
  select * into m from public.sf_machines where id = target and revoked_at is null;
  if act is null then return jsonb_build_object('error', format('A %s command can''t go to a teammate''s machine.', kind)); end if;
  if m.id is null then return jsonb_build_object('not_found', 'no such machine'); end if;
  if m.owner_id = who then return jsonb_build_object('error', 'That is your own machine: send to it the usual way.'); end if;
  if kind = 'start' then
    tname := (select name from public.sf_teams where id = m.team_id);
    if tname is null or not exists (select 1 from public.sf_members where team_id = m.team_id and user_id = who and joined_at is not null) then
      return jsonb_build_object('not_found', 'no such machine');
    end if;
    -- Of a session that isn't there yet, the machine is known, so a rule about machines holds here too.
    d := public.sf_authorize_for(who, act, 'sfn:' || tname || ':team',
      jsonb_build_object('sf:Machine', m.name, 'sf:Owner', public.sf_address(m.team_id, m.owner_id)));
    if d ->> 'decision' <> 'ALLOW' then return public.sf_refusal(act, 'sfn:' || tname || ':team') || jsonb_build_object('team', m.team_id, 'resource', 'sfn:' || tname || ':team'); end if;
    if not m.team_start then return jsonb_build_object('error', format('%s doesn''t take new sessions from the team (its owner: sf team put machine %s --start on%s).', m.name, m.name,
      case when m.team_commands then ' --commands on' end), 'team', m.team_id); end if;
    return jsonb_build_object('team', m.team_id, 'resource', 'sfn:' || tname || ':team');
  end if;
  select * into s from public.sf_sessions where id = session and owner_id = m.owner_id and deleted_at is null and (machine_id = m.id or host_machine = m.id);
  tname := (select name from public.sf_teams where id = s.team_id);
  if s.id is null or tname is null then return jsonb_build_object('not_found', 'no such session'); end if;
  d := public.sf_authorize_for(who, act, 'sfn:' || tname || ':session/' || s.id);
  if d ->> 'decision' = 'NOT_FOUND' then return jsonb_build_object('not_found', 'no such session'); end if;
  if d ->> 'decision' <> 'ALLOW' then
    return public.sf_refusal(act, 'sfn:' || tname || ':session/' || s.id, d ->> 'sid') || jsonb_build_object('team', s.team_id, 'resource', 'sfn:' || tname || ':session/' || s.id);
  end if;
  -- What its owner offers, they offer the machine's own team, which need not be the one the session is in.
  if not m.team_commands or m.team_id is distinct from s.team_id then
    return jsonb_build_object('error', format('%s doesn''t take commands from the team (its owner: sf team put machine %s --commands on%s).', m.name, m.name,
      case when m.team_start then ' --start on' end), 'team', s.team_id);
  end if;
  return jsonb_build_object('team', s.team_id, 'resource', 'sfn:' || tname || ':session/' || s.id);
end $$;

-- Queues a sealed command for a teammate's machine.
create or replace function public.sf_team_command(id uuid, target uuid, sender uuid, kind text, body text, sig text, session text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c jsonb; owner uuid;
begin
  perform public.sf_check_machine(sender);
  if octet_length(body) > 65536 then raise exception 'sf_invalid: a command is 64 KB at most'; end if;
  c := public.sf_command_check((select auth.uid()), kind, target, session);
  if c ? 'not_found' then raise exception 'sf_not_found: %', c ->> 'not_found' using errcode = 'P0002'; end if;
  if c ? 'team' then
    perform public.sf_log((c ->> 'team')::uuid, public.sf_command_action(kind), coalesce(c ->> 'resource', ''), case when c ? 'error' then 'DENY' else 'ALLOW' end,
      jsonb_build_object('command', id, 'machine', (select name from public.sf_machines where sf_machines.id = target)));
  end if;
  if c ? 'error' then return jsonb_build_object('error', c ->> 'error'); end if;
  if (select count(*) from public.sf_commands x where x.sender_owner = (select auth.uid()) and x.status = 'queued') >= 100 then
    raise exception 'sf_invalid: 100 commands to teammates are already waiting';
  end if;
  owner := (select owner_id from public.sf_machines where sf_machines.id = target);
  perform set_config('sf.vouch', 'on', true);
  insert into public.sf_commands (id, owner_id, target_machine, sender_machine, body, sig, sender_owner, kind, session_id)
  values ($1, owner, target, sender, body, sig, (select auth.uid()), kind, session);
  perform set_config('sf.vouch', 'off', true);
  return jsonb_build_object('queued', $1);
end $$;

-- For the target machine: who sent a teammate's command (their machine's
-- keys and their email), and whether they still may. Also through which team
-- they may, and the offer its own row holds now (team_offer): the machine takes
-- the command only if it agreed to that offer for that team itself. `answers`:
-- whether a message of theirs may settle a question the session asks, which is an
-- answer like an approval's and so needs sf:Approve, not only sf:SendMessage.
create or replace function public.sf_command_sender(command uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare c public.sf_commands; m public.sf_machines; why jsonb;
begin
  perform public.sf_check_signin();
  select * into c from public.sf_commands where id = command and owner_id = (select auth.uid()) and sender_owner is not null;
  if c.id is null then raise exception 'sf_not_found: no such command' using errcode = 'P0002'; end if;
  select * into m from public.sf_machines where id = c.sender_machine and owner_id = c.sender_owner and revoked_at is null;
  why := public.sf_command_check(c.sender_owner, c.kind, c.target_machine, c.session_id);
  return jsonb_build_object('email', (select lower(email) from auth.users where id = c.sender_owner),
    'machine', m.name, 'machine_id', m.id, 'device_key', m.device_key, 'seal_key', m.seal_key,
    'allowed', m.id is not null and not (why ? 'error' or why ? 'not_found'),
    'answers', c.kind = 'send' and m.id is not null
      and not (public.sf_command_check(c.sender_owner, 'answer', c.target_machine, c.session_id) ?| array['error', 'not_found']),
    'why', coalesce(why ->> 'error', why ->> 'not_found', case when m.id is null then 'the sender''s machine is revoked' end),
    'team', why ->> 'team', 'offer', (select x.team_offer from public.sf_machines x where x.id = c.target_machine));
end $$;

-- Live events for a teammate who sent to or is attached to a session: the
-- hosting machine adds a copy sealed to their machine (reader, reader_machine).
create index if not exists sf_live_reader on public.sf_live (reader, session_id, seq) where reader is not null;
create policy sf_watch on public.sf_live for select to authenticated using (reader = (select auth.uid()));
-- A copy goes only to someone the writer shares a team with, and is only of a session of the writer's own:
-- a copy of anyone else's would put events into what that reader sees of it, their own sessions included.
-- Whose a session is gets looked up as the schema's owner, since the writer sees only the sessions shared with
-- them. A session with no row yet (just started) passes; the reader's sf takes copies only from the machine a
-- session is on (rows in cli/src/remote/client.ts).
create or replace function public.sf_others_session(s text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.sf_sessions where id = s and owner_id <> (select auth.uid()))
$$;
revoke execute on function public.sf_others_session(text) from public, anon;
grant execute on function public.sf_others_session(text) to authenticated;
drop policy if exists sf_reader on public.sf_live;
create policy sf_reader on public.sf_live as restrictive for insert to authenticated
  with check (reader is null or (reader = any (array(select public.sf_readable_owners())) and not public.sf_others_session(session_id)));

-- ---- Token scopes ----
--
-- sf trust token --project/--action: the token's own Supabase session is
-- known by its session_id claim, and the scope narrows everything it reads,
-- your own sessions included: restrictive policies, one lookup per statement.
create index if not exists sf_tokens_session on public.sf_tokens (session_id) where session_id is not null;
grant select (id, name, created_at, last_used_at, scope) on public.sf_tokens to authenticated;

create or replace function public.sf_token_scope() returns jsonb
language sql stable security definer set search_path = '' as $$
  select t.scope from public.sf_tokens t
  where t.session_id = nullif((select auth.jwt()) ->> 'session_id', '')::uuid and t.owner_id = (select auth.uid()) and t.scope is not null
$$;
-- The sessions a scoped token reaches for one action: its projects only, if it names some.
-- The caller's own and the team's are read apart, each by its index: one read with an
-- "or" between them goes through every session of the project. Neither is read when the
-- scope's actions don't name this one. The scope is looked up once ("materialized"): left
-- in the query, Postgres asks for it again at every session.
create or replace function public.sf_token_sessions(act text) returns setof text
language sql stable security definer set search_path = '' as $$
  with t as materialized (select public.sf_token_scope() as scope)
  select s.id from t, lateral (
    select o.id, o.project from public.sf_sessions o where o.owner_id = (select auth.uid())
    union all
    select o.id, o.project from public.sf_sessions o where o.id in (select public.sf_team_sessions(act))
  ) s
  where (not t.scope ? 'actions' or exists (select 1 from jsonb_array_elements_text(t.scope -> 'actions') a where public.sf_glob(a, act)))
    and (not t.scope ? 'projects' or (s.project is not null and t.scope -> 'projects' ? s.project))
$$;
do $$
declare t text; col text; act text;
begin
  foreach t in array array['sf_sessions:id:sf:ListSessions', 'sf_messages:session_id:sf:ReadSession', 'sf_steps:session_id:sf:ReadTranscript', 'sf_chunks:session_id:sf:ReadSession', 'sf_files:session_id:sf:ReadFiles'] loop
    act := substr(t, length(split_part(t, ':', 1)) + length(split_part(t, ':', 2)) + 3);
    col := split_part(t, ':', 2);
    t := split_part(t, ':', 1);
    execute format('drop policy if exists sf_token_scope on public.%I', t);
    execute format('create policy sf_token_scope on public.%I as restrictive for select to authenticated using ((select public.sf_token_scope()) is null or %I in (select public.sf_token_sessions(%L)))', t, col, act);
  end loop;
end $$;

-- Whether the caller's token may do this, for what belongs to no session: machines,
-- saved skills, saving. A sign-in or a token without a scope may. A scope allows what
-- its actions name: these are in no project, so naming projects alone allows none of
-- them, and a token "for one project" reads nothing outside it.
create or replace function public.sf_token_may(act text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select exists (select 1 from jsonb_array_elements_text(t.scope -> 'actions') a where public.sf_glob(a, act))
    from (select public.sf_token_scope() as scope) t where t.scope is not null), true)
$$;
-- A token that may only save (sf:SaveSession) sits where others can read it (a
-- cloud environment's variables), so it must not read machines or skills either.
drop policy if exists sf_token_scope on public.sf_machines;
create policy sf_token_scope on public.sf_machines as restrictive for select to authenticated
  using ((select public.sf_token_may('sf:ListMachines')));
-- No scope lets a token open sessions, so it sees no browsers, and sends as none: only as the app it is
-- for, if a machine let that in.
create or replace function public.sf_token_app() returns uuid
language sql stable security definer set search_path = '' as $$
  select t.app from public.sf_tokens t
  where t.session_id = nullif((select auth.jwt()) ->> 'session_id', '')::uuid and t.owner_id = (select auth.uid())
$$;
drop policy if exists sf_token_scope on public.sf_browsers;
create policy sf_token_scope on public.sf_browsers as restrictive for all to authenticated
  using ((select public.sf_token_scope()) is null or id = (select public.sf_token_app()));
drop policy if exists sf_token_scope on public.sf_skills;
create policy sf_token_scope on public.sf_skills as restrictive for select to authenticated using ((select public.sf_token_may('sf:ReadSkill')));
drop policy if exists sf_token_scope on public.sf_skill_versions;
create policy sf_token_scope on public.sf_skill_versions as restrictive for select to authenticated using ((select public.sf_token_may('sf:ReadSkill')));

-- Of these sessions, the ones with a message the caller can read. It runs as the caller,
-- so the policies on sf_messages decide it. A session's row holds some of what was said in
-- it (its last message, its plan and latest step), and to list a session is not to read
-- it: sf-api shows those only for the sessions this returns.
create or replace function public.sf_readable_sessions(sessions text[]) returns table (id text)
language sql stable security invoker set search_path = '' as $$
  select s.id from unnest(sessions) s(id) where exists (select 1 from public.sf_messages m where m.session_id = s.id)
$$;
revoke execute on function public.sf_readable_sessions(text[]) from public, anon;
grant execute on function public.sf_readable_sessions(text[]) to authenticated;

-- Every table the API reaches, for reading and for writing: only with a sign-in that wasn't
-- ended (sf_session_live). One restrictive policy each, which no other policy can widen, made
-- here for every table that has a policy at all, so one added above is covered without a word.
do $$
declare t text;
begin
  for t in select distinct tablename from pg_policies where schemaname = 'public' and tablename like 'sf\_%' loop
    execute format('drop policy if exists sf_signed_in on public.%I', t);
    execute format('create policy sf_signed_in on public.%I as restrictive for all to authenticated using ((select public.sf_session_live()))', t);
  end loop;
end $$;

-- The messages (seq -1: the session's title) that match a query best, by keywords and,
-- with a vector, by meaning: at most 200 of each, with their ranks. Row-level security
-- can't do this fast: Postgres won't look up a text match in an index until the policy
-- has passed each row, so a search would read everyone's messages. So this runs without it
-- and applies the same rules itself (sf_read and sf_token_scope), first narrowed to the
-- people whose sessions the caller can see, which is what the indexes start with.
-- It gives ids and ranks only; sf_hybrid_search reads the text, under the policies.
create or replace function public.sf_search_hits(tsq tsquery, vec extensions.halfvec(384) default null,
  filter_agent text default null, filter_account text default null, filter_machines uuid[] default null)
returns table (session_id text, seq integer, keyword_rank integer, semantic_rank integer)
language plpgsql stable security definer set search_path = '' set plan_cache_mode = force_custom_plan as $$
#variable_conflict use_column
declare
  me uuid := (select auth.uid());
  owners uuid[] := array(select public.sf_readable_owners());
  scoped boolean := public.sf_token_scope() is not null;
begin
  perform public.sf_check_signin();
  -- 16 words and what joins them: the most sf_hybrid_search sends. A wider query, sent here directly, would rank for seconds.
  if numnode(tsq) > 31 then raise exception 'sf_invalid: a search takes at most 16 words'; end if;
  return query
  with eligible as not materialized (
    select s.* from public.sf_sessions s
    where s.owner_id = any(owners) and s.deleted_at is null
      and (filter_agent is null or s.agent = filter_agent)
      and (filter_account is null or s.account = filter_account)
      and (filter_machines is null or s.machine_id = any(filter_machines))
  ),
  -- Rank sessions, so a long transcript can't take up every candidate slot.
  keyword as (
    select k.sid, k.n, row_number() over (order by k.rank desc, k.sid)::integer as r
    from (select distinct on (x.sid) x.* from (
      select m.session_id as sid, m.seq as n, ts_rank_cd(m.fts, tsq) as rank from public.sf_messages m join eligible s on s.id = m.session_id
      where m.owner_id = any (owners) and m.fts @@ tsq
        and (m.owner_id = me or m.session_id in (select public.sf_team_sessions('sf:ReadSession')))
        and (not scoped or m.session_id in (select public.sf_token_sessions('sf:ReadSession')))
      union all
      select s.id, -1, ts_rank_cd(s.fts, tsq) * 2 from eligible s
      where s.owner_id = any (owners) and s.fts @@ tsq
        and (s.owner_id = me or s.id in (select public.sf_team_sessions('sf:ListSessions')))
        and (not scoped or s.id in (select public.sf_token_sessions('sf:ListSessions')))
    ) x order by x.sid, x.rank desc, x.n) k
    order by k.rank desc, k.sid limit 200
  ),
  semantic as (
    -- A message by its nearest vector: its own, or one of its parts.
    select v.sid, v.n, row_number() over (order by v.d, v.sid)::integer as r
    from (select distinct on (x.sid) x.* from (
      (select m.session_id as sid, m.seq as n, m.embedding operator(extensions.<=>) vec as d from public.sf_messages m join eligible s on s.id = m.session_id
       where vec is not null and m.embedding is not null and m.owner_id = any (owners)
         and (m.owner_id = me or m.session_id in (select public.sf_team_sessions('sf:ReadSession')))
         and (not scoped or m.session_id in (select public.sf_token_sessions('sf:ReadSession')))
      )
      union all
      (select c.session_id, c.seq, c.embedding operator(extensions.<=>) vec from public.sf_chunks c join eligible s on s.id = c.session_id
       where vec is not null and c.embedding is not null and c.owner_id = any (owners)
         and (c.owner_id = me or c.session_id in (select public.sf_team_sessions('sf:ReadSession')))
         and (not scoped or c.session_id in (select public.sf_token_sessions('sf:ReadSession')))
      )
    ) x order by x.sid, x.d, x.n) v
    order by v.d, v.sid limit 200
  )
  select coalesce(k.sid, v.sid), coalesce(k.n, v.n), k.r, v.r
  from keyword k full outer join semantic v on k.sid = v.sid;
end $$;

-- Sessions best matching a query, best first, with the message that matched
-- best. With the query's vector, meaning and keywords together; without one,
-- keywords only, and exactly: every word ("phrases", or, -word).
-- Keywords cost their number times the messages they are in, so a search reads
-- the first 1,000 characters of the query and at most 16 words of them: a longer
-- query goes by its first 16 words, all of which must match without a vector.
create or replace function public.sf_hybrid_search(
  query_text text,
  query_embedding extensions.halfvec(384) default null,
  match_count integer default 20,
  filter_agent text default null, filter_account text default null, filter_machines uuid[] default null
) returns table (session_id text, seq integer, score double precision, keyword_rank integer, semantic_rank integer, role text, snippet text)
language sql stable security invoker set search_path = '' as $$
  -- With a vector any word may match, ranked by how many and how well, since
  -- the vectors carry the meaning and an all-words rule would drop most hits.
  with typed as materialized (
    select websearch_to_tsquery('english'::regconfig, left(query_text, 1000)) as tsq,
      -- The first 16 words as the index has them, each quoted as one word of a query.
      array_to_string(array(select '''' || replace(replace(w.lexeme, '\', '\\'), '''', '''''') || ''''
        from unnest(to_tsvector('english'::regconfig, left(query_text, 1000))) w
        order by w.positions[1], w.lexeme limit 16), case when query_embedding is null then ' & ' else ' | ' end) as words),
  q as materialized (
    select case when query_embedding is null and numnode(t.tsq) <= 31 then t.tsq
      else coalesce(nullif(t.words, '')::tsquery, ''::tsquery) end as tsq
    from typed t),
  hits as materialized (
    select h.session_id, h.seq, h.keyword_rank, h.semantic_rank,
      coalesce(1.0 / (60 + h.keyword_rank), 0) + coalesce(1.0 / (60 + h.semantic_rank), 0) as score
    from q cross join lateral public.sf_search_hits(q.tsq, query_embedding, filter_agent, filter_account, filter_machines) h
  ),
  best as materialized (
    select h.* from hits h join public.sf_sessions s on s.id = h.session_id and s.deleted_at is null
    order by h.score desc, h.session_id limit least(match_count, 100)
  )
  -- The text is read, and a snippet made, only for what is returned.
  select b.session_id, b.seq, b.score, b.keyword_rank, b.semantic_rank,
    case when b.seq < 0 then 'title' else public.sf_json(m.body) ->> 'role' end,
    ts_headline('english'::regconfig, left(coalesce(public.sf_text(m.body), public.sf_title(s.meta)), 20000), q.tsq,
      'StartSel=**, StopSel=**, MaxWords=30, MinWords=12, MaxFragments=1')
  from best b
  cross join q
  join public.sf_sessions s on s.id = b.session_id
  left join public.sf_messages m on m.session_id = b.session_id and m.seq = b.seq
  order by b.score desc, b.session_id
$$;
revoke execute on function public.sf_search_hits(tsquery, extensions.halfvec, text, text, uuid[]), public.sf_hybrid_search(text, extensions.halfvec, integer, text, text, uuid[]) from public, anon;
grant execute on function public.sf_search_hits(tsquery, extensions.halfvec, text, text, uuid[]), public.sf_hybrid_search(text, extensions.halfvec, integer, text, text, uuid[]) to authenticated;

-- Sessions that run on none of the user's machines, saved through sf-api
-- (already redacted there): a chat kept with its save tool (source chat), and
-- cloud sessions by their telemetry (source cloud). They belong to a machine
-- named web, a row with no keys, so nothing trusts or sends to it.
--
-- events, in order: {role, text, ts?} or, between the messages, {step, ts?}.
-- They go on from what is there, numbered as the native upload numbers them: a
-- user message starts turn n (seq 2n), the newest reply is its answer (2n+1).
-- Sending the same again adds nothing: cloud events have times, and older ones
-- are skipped; of a chat, the messages it ends with already are.
--
-- cloud is the Claude project a thread is of: {project, projectName}. What it leaves out stays as it was saved.
drop function if exists public.sf_save(text, jsonb, text, text, text, text);
create or replace function public.sf_save(source text, events jsonb, native text default null, session text default null,
  agent text default 'claude', title text default null, cloud jsonb default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_variable
declare
  me uuid := (select auth.uid());
  web uuid; off boolean;
  s public.sf_sessions; e jsonb; m jsonb; said jsonb; had text[]; got text[];
  turn integer; line integer; k integer; added integer := 0; at timestamptz; last timestamptz; began timestamptz;
begin
  perform public.sf_check_signin();
  if not public.sf_token_may('sf:SaveSession') then return jsonb_build_object('error', 'This token may not save sessions (sf:SaveSession).'); end if;
  if source not in ('chat', 'cloud') or agent not in ('claude', 'codex') or jsonb_typeof(events) <> 'array' then raise exception 'sf_invalid: source, agent or events'; end if;
  -- They are added one at a time, so many more would run a call to the time limit; sf-api sends a long one in parts.
  if jsonb_array_length(events) > 2000 then raise exception 'sf_invalid: a save takes at most 2000 events'; end if;
  select x.id, x.revoked_at is not null into web, off from public.sf_machines x where x.owner_id = me and x.platform = 'web';
  if web is null then
    perform pg_advisory_xact_lock(hashtextextended('sf_save ' || me, 0)); -- one web machine each, also when the first two saves come at once
    select x.id into web from public.sf_machines x where x.owner_id = me and x.platform = 'web';
    if web is null then insert into public.sf_machines (id, owner_id, name, platform) values (gen_random_uuid(), me, 'web', 'web') returning id into web; end if;
  end if;
  if off then
    return jsonb_build_object('error', 'Saving from the web was switched off (sf trust rm web).');
  end if;

  if session is null then
    native := coalesce(native, gen_random_uuid()::text);
    session := left(encode(sha256(convert_to(concat_ws(':', web, agent, source, native), 'UTF8')), 'hex'), 32);
    insert into public.sf_sessions (id, owner_id, machine_id, agent, account, native_id, meta, updated_at)
      values (session, me, web, agent, source, native, 'p1.{}', '-infinity') on conflict (id) do nothing;
  end if;
  -- Held until the end, so two saves at once can't take the same numbers.
  select * into s from public.sf_sessions x where x.id = session and x.owner_id = me and x.machine_id = web and x.account = source for update;
  if s.id is null then return jsonb_build_object('error', 'No saved chat ' || session || '. Leave id out to save this one as new.'); end if;
  if s.deleted_at is not null then return jsonb_build_object('error', 'That session was removed (sf restore brings it back).'); end if;

  m := public.sf_json(s.meta);
  line := s.line_count;
  last := s.updated_at;
  select coalesce(max(x.seq) / 2, 0) into turn from public.sf_messages x where x.session_id = s.id;
  if source = 'chat' then
    -- Read as the saved ones are (sf_json). A turn's replies are all in its steps, and only the last is its message.
    select array_agg(j ->> 'role' || ' ' || (j ->> 'text') order by o) into got
      from (select public.sf_json('p1.' || i::text) as j, o from jsonb_array_elements(events) with ordinality x(i, o)) x;
    select array_agg(x.j ->> 'role' || ' ' || (x.j ->> 'text') order by x.turn, x.at) into had from (
      select * from (
        select y.seq / 2 as turn, -1 as at, public.sf_json(y.body) as j from public.sf_messages y where y.session_id = s.id and y.seq % 2 = 0
        union all
        select y.turn, y.seq, public.sf_json(y.body) -> 0 from public.sf_steps y where y.session_id = s.id
      ) y order by y.turn desc, y.at desc limit cardinality(got)) x;
    for k in reverse least(cardinality(had), cardinality(got)) .. 1 loop
      if had[cardinality(had) - k + 1 :] = got[: k] then
        select coalesce(jsonb_agg(j order by o), '[]') into events from jsonb_array_elements(events) with ordinality x(j, o) where o > k;
        exit;
      end if;
    end loop;
  end if;

  for e in select j from jsonb_array_elements(events) with ordinality x(j, o) order by o loop
    at := coalesce((e ->> 'ts')::timestamptz, now());
    -- The session is ordered by its newest event and takes nothing older after it. An event dated
    -- "infinity", or a time still to come, would keep it first in every list and closed for good.
    continue when not isfinite(at) or at > now() + interval '5 minutes';
    continue when source = 'cloud' and at <= s.updated_at;
    began := coalesce(began, at);
    if e ->> 'role' = 'user' then turn := turn + 1; end if;
    if e ? 'role' then
      said := jsonb_strip_nulls(jsonb_build_object('role', e ->> 'role', 'text', e ->> 'text', 'ts', e ->> 'ts'));
      insert into public.sf_messages (session_id, seq, owner_id, body) values (s.id, turn * 2 + (e ->> 'role' <> 'user')::int, me, 'p1.' || said::text)
        on conflict (session_id, seq) do update set body = excluded.body;
      m := m || jsonb_build_object('lastMessage', left(e ->> 'text', 300));
      if e ->> 'role' = 'user' and not m ? 'title' then m := m || jsonb_build_object('title', left(regexp_replace(e ->> 'text', '\s+', ' ', 'g'), 80)); end if;
    end if;
    -- Every reply is a step too, as in a transcript: a turn can have several, and only the last is its message.
    if e ? 'step' or e ->> 'role' = 'assistant' then
      insert into public.sf_steps (session_id, seq, turn, owner_id, body) values (s.id, line, turn, me,
        'p1.' || jsonb_build_array(coalesce(e -> 'step', said || '{"kind": "message"}') || jsonb_build_object('ts', e ->> 'ts'))::text);
    end if;
    line := line + 1;
    added := added + 1;
    last := greatest(last, at);
  end loop;
  if title is not null then m := m || jsonb_build_object('title', title); end if;
  if cloud is not null then m := m || jsonb_build_object('cloud', coalesce(m -> 'cloud', '{}') || jsonb_strip_nulls(cloud)); end if;
  if added = 0 and s.updated_at = '-infinity' then
    delete from public.sf_sessions x where x.id = s.id;
    return jsonb_build_object('added', 0);
  end if;
  update public.sf_sessions x set meta = 'p1.' || m::text, line_count = line, updated_at = last, synced_at = now(),
    created_at = coalesce(x.created_at, began, now()) where x.id = s.id;
  return jsonb_build_object('id', s.id, 'title', m ->> 'title', 'added', added);
end $$;

-- For sf-api: whether the caller may read a team session's files or transcript,
-- logged, and the owner whose Storage folder holds them. Self reads aren't
-- logged, but a scoped token's go through its scope.
create or replace function public.sf_team_read(session text, act text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare s record; tname text; d jsonb;
begin
  perform public.sf_check_signin();
  if act not in ('sf:ReadFiles', 'sf:ReadTranscript') then raise exception 'sf_invalid: %', act; end if;
  select ss.owner_id, ss.team_id into s from public.sf_sessions ss where ss.id = session and ss.deleted_at is null;
  select name into tname from public.sf_teams where id = s.team_id;
  if s.owner_id = (select auth.uid()) then
    if public.sf_token_scope() is not null and (public.sf_authorize_for(s.owner_id, act, 'sfn:' || coalesce(tname, '-') || ':session/' || session)) ->> 'decision' <> 'ALLOW' then
      return null;
    end if;
    return s.owner_id;
  end if;
  d := public.sf_authorize_for((select auth.uid()), act, 'sfn:' || coalesce(tname, '-') || ':session/' || session);
  if s.team_id is not null then perform public.sf_log(s.team_id, act, 'sfn:' || tname || ':session/' || session, d ->> 'decision'); end if;
  if d ->> 'decision' <> 'ALLOW' then return null; end if;
  return s.owner_id;
end $$;

do $$
declare f text;
begin
  foreach f in array array['sf_compiled(uuid)', 'sf_expire_grants()', 'sf_request_context(uuid, uuid)', 'sf_context(public.sf_sessions, uuid)',
    'sf_lint(jsonb, boolean)', 'sf_role_statements(uuid, text)', 'sf_machine_guard()', 'sf_command_guard()',
    'sf_command_check(uuid, text, uuid, text)'] loop
    execute format('revoke execute on function public.%s from public, anon, authenticated', f);
  end loop;
  foreach f in array array['sf_condition_keys()', 'sf_condition_ops()', 'sf_cond(jsonb, jsonb)', 'sf_statement_cond(jsonb)', 'sf_expand(jsonb)',
    'sf_my_rules(text)', 'sf_command_action(text)', 'sf_token_scope()', 'sf_token_app()', 'sf_token_sessions(text)', 'sf_token_may(text)', 'sf_save(text, jsonb, text, text, text, text, jsonb)',
    'sf_permission_policy(text, jsonb, uuid)', 'sf_permission_policy_rm(text, text, uuid)',
    'sf_permission_machine(text, text, uuid, boolean, boolean, boolean)', 'sf_permission_unused(text, integer)',
    'sf_team_command(uuid, uuid, uuid, text, text, text, text)', 'sf_command_sender(uuid)', 'sf_team_read(text, text)'] loop
    execute format('revoke execute on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;

-- What the API may do with each table: what its policies are for. Supabase gives the
-- API's roles every right on a new table, and policies don't stop all of them: they say
-- nothing about truncate, which empties a table for everyone.
do $$
declare w text[]; seq text;
begin
  foreach w slice 1 in array array[
    ['sf_keyring', 'select, insert, update'],
    ['sf_machines', 'select, insert, update, delete'],
    ['sf_browsers', 'select'],
    ['sf_sessions', 'select, insert, update, delete'],
    ['sf_messages', 'select, insert, update, delete'],
    ['sf_steps', 'select, insert, update, delete'],
    ['sf_chunks', 'select'],
    ['sf_files', 'select, insert, update, delete'],
    ['sf_commands', 'select, insert, update, delete'],
    ['sf_live', 'select, insert, delete'],
    ['sf_skills', 'select, insert, update, delete'],
    ['sf_skill_versions', 'select, insert, update, delete']] loop
    execute format('revoke all on public.%I from anon, authenticated', w[1]);
    execute format('grant %s on public.%I to authenticated', w[2], w[1]);
  end loop;
  -- Only the tables' own numbering uses these.
  foreach seq in array array[pg_get_serial_sequence('public.sf_live', 'seq'), pg_get_serial_sequence('public.sf_audit', 'id')] loop
    execute format('revoke all on sequence %s from anon, authenticated', seq);
  end loop;
end $$;

-- ---- The sf API (api/openapi.json) ----
--
-- One function an operation, sf_api_<operation>, with the request as its only argument, so that
-- PostgREST passes the body on as it is: POST /rest/v1/rpc/sf_api_<operation>. They run as the caller:
-- the policies above decide what each one reaches, and nothing here widens them. Not here: signing in and
-- searching by meaning, which need more than the database (functions/sf-api), and the end of sf_api_machines_rm.
-- sf_call_ functions are what they share.

-- Refuses a call the way the API says: PostgREST makes the answer's status and body of an error with this state.
create or replace function public.sf_call_refuse(code text, message text) returns void
language plpgsql stable set search_path = '' as $$
declare trace text := nullif(current_setting('request.headers', true), '')::jsonb ->> 'traceparent';
begin
  raise sqlstate 'PGRST' using message = jsonb_build_object('code', code, 'message', message)::text,
    detail = jsonb_build_object('status', case code when 'invalid' then 400 when 'signed_out' then 401 when 'denied' then 403
        when 'not_found' then 404 when 'conflict' then 409 when 'too_large' then 413 when 'busy' then 429 end,
      'headers', jsonb_strip_nulls(jsonb_build_object('traceparent', trace, 'Retry-After', case when code = 'busy' then '2' end)))::text;
end $$;

-- The API's code for an error of Postgres or of sf's own functions; null for one that says nothing about the
-- request (the disk is full, a mistake in here), which sf is to take for no answer.
create or replace function public.sf_call_code(state text, said text) returns text
language sql immutable set search_path = '' as $$
  select case
    when said like 'sf\_invalid:%' then 'invalid'
    when said like 'sf\_not\_found:%' or state in ('P0002', '23503') then 'not_found'
    when said like 'sf\_skill\_conflict:%' or state = '23505' then 'conflict'
    -- P0001: a trigger said no, such as sf_keep_revoked.
    when state in ('42501', 'P0001') then 'denied'
    when state in ('40001', '40P01', '55P03') then 'busy'
    when left(state, 2) in ('21', '22', '23', '54') then 'invalid'
  end
$$;
create or replace function public.sf_call_words(state text, said text) returns text
language sql immutable set search_path = '' as $$
  select case when said like '%row-level security%' then 'This sign-in may not change that.'
    when state in ('40001', '40P01', '55P03') then 'Someone else is changing the same rows.'
    else regexp_replace(said, '^sf_\w+: ', '') end
$$;
-- For the end of every function: says an error in the API's words, or returns for one that has none.
create or replace function public.sf_call_failed(state text, said text) returns void
language plpgsql stable set search_path = '' as $$
begin
  if state <> 'PGRST' and public.sf_call_code(state, said) is not null then
    perform public.sf_call_refuse(public.sf_call_code(state, said), public.sf_call_words(state, said));
  end if;
end $$;

-- The same for what is written down before it is refused: an error would take back the line in the team's audit log
-- too. So this is no error but the function's answer, with the status that PostgREST gives it.
create or replace function public.sf_call_denied(message text) returns jsonb
language sql set search_path = '' as $$
  select jsonb_build_object('code', 'denied', 'message', message) from (select set_config('response.status', '403', true)) x
$$;

-- For the start of every function. The policies would show an ended sign-in empty tables: this says why.
create or replace function public.sf_call_start(body jsonb) returns void
language plpgsql stable set search_path = '' as $$
declare trace text := nullif(current_setting('request.headers', true), '')::jsonb ->> 'traceparent';
begin
  if trace is not null then
    perform set_config('response.headers', jsonb_build_array(jsonb_build_object('traceparent', trace))::text, true);
  end if;
  if not public.sf_session_live() then
    perform public.sf_call_refuse('signed_out', 'This sign-in has ended. Run sf login.');
  end if;
  if jsonb_typeof(body) is distinct from 'object' then
    perform public.sf_call_refuse('invalid', 'The request is not a JSON object.');
  end if;
  -- Writing a small one out as text again only to measure it would cost more than the rest of a call.
  if pg_column_size(body) > 1000000 and octet_length(body::text) > 2000000 then
    perform public.sf_call_refuse('too_large', 'The request is over 2 MB. Send it in parts.');
  end if;
end $$;

-- One answer's worth of rows: `docs` in order, one more than fits by number if there are more, and for each
-- the key it can be gone on from. `next` also says how many were given, since `wanted` counts over all parts.
create or replace function public.sf_call_page(what text, docs jsonb[], keys jsonb[], given integer, wanted integer, part integer default 1000) returns jsonb
language sql immutable set search_path = '' as $$
  with r as (
    select d.doc, d.i, sum(octet_length(d.doc::text) + 2) over (order by d.i) as size from unnest(docs) with ordinality d(doc, i)
  ), fit as (select r.doc, r.i from r where r.i <= least(1000, part, wanted - given) and (r.i = 1 or r.size <= 950000)),
  n as (select count(*)::integer as n from fit)
  select jsonb_build_object(what, coalesce((select jsonb_agg(fit.doc order by fit.i) from fit), '[]'))
    || case when n.n < cardinality(docs) and given + n.n < wanted then jsonb_build_object('next', jsonb_build_array(given + n.n, keys[n.n])::text) else '{}' end
  from n
$$;
-- How many rows were asked for over all parts, and how many to look up for this one.
create or replace function public.sf_call_wanted(q jsonb, usual integer default 2147483646) returns integer
language sql immutable set search_path = '' as $$ select coalesce((q ->> 'limit')::integer, usual) $$;
create or replace function public.sf_call_list(list jsonb) returns text[]
language sql immutable set search_path = '' as $$ select case when jsonb_typeof(list) <> 'null' then array(select jsonb_array_elements_text(list)) end $$;

-- What a person changes of a machine, as one value: a change made with an older one is refused. Made of the
-- fields and not counted, so a write that doesn't come through here changes it too. A heartbeat doesn't.
create or replace function public.sf_call_revision(m public.sf_machines) returns text
language sql immutable set search_path = '' as $$
  select md5(jsonb_build_array(m.name, m.name_tag, m.platform, m.device_key, m.device_key_tag, m.seal_key)::text)
$$;
-- A machine of the caller's that wasn't removed.
create or replace function public.sf_call_machine(m uuid) returns void
language plpgsql stable set search_path = '' as $$
declare gone timestamptz;
begin
  if m is null then perform public.sf_call_refuse('invalid', 'The request names no machine.'); end if;
  select revoked_at into gone from public.sf_machines where id = m and owner_id = (select auth.uid());
  if not found then perform public.sf_call_refuse('not_found', 'There is no such machine.'); end if;
  if gone is not null then perform public.sf_call_refuse('denied', 'This machine was removed. Run sf login.'); end if;
end $$;

create or replace function public.sf_api_keyring_show(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
begin
  perform public.sf_call_start($1);
  return jsonb_build_object('keyring', (select jsonb_build_object('by_recovery', k.by_recovery, 'created_at', k.created_at,
    'rotated_at', k.rotated_at, 'revision', md5(k.by_recovery::text)) from public.sf_keyring k where k.owner_id = (select auth.uid())));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_keyring_save(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare had jsonb; new_key jsonb := $1 -> 'by_recovery';
begin
  perform public.sf_call_start($1);
  if jsonb_typeof(new_key) is distinct from 'object' then perform public.sf_call_refuse('invalid', 'The request has no key.'); end if;
  if $1 ->> 'revision' is null then
    insert into public.sf_keyring (by_recovery) values (new_key) on conflict (owner_id) do nothing;
  end if;
  select by_recovery into had from public.sf_keyring where owner_id = (select auth.uid()) for update;
  -- The same again, after an answer that was lost, is no conflict.
  if had is distinct from new_key then
    if had is null or md5(had::text) is distinct from $1 ->> 'revision' then
      perform public.sf_call_refuse('conflict', 'There is a key already, or a newer one. Read it again.');
    end if;
    update public.sf_keyring set by_recovery = new_key, by_passphrase = null, rotated_at = now() where owner_id = (select auth.uid());
  end if;
  return jsonb_build_object('revision', md5(new_key::text));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_machines(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare me uuid := (select auth.uid()); whose text := coalesce($1 ->> 'whose', 'mine'); want text[]; ids uuid[]; at jsonb; docs jsonb[]; keys jsonb[];
begin
  perform public.sf_call_start($1);
  want := public.sf_call_list($1 -> 'fields');
  ids := public.sf_call_list($1 -> 'ids');
  at := ($1 ->> 'next')::jsonb;
  select array_agg(x.doc order by x.id), array_agg(to_jsonb(x.id) order by x.id) into docs, keys from (
    select m.id::text as id, (select jsonb_object_agg(e.key, e.value) from jsonb_each(
        (to_jsonb(m)) || jsonb_build_object('revision', public.sf_call_revision(m))) e
      where want is null or e.key = 'id' or e.key = any (want)) as doc
    from public.sf_machines m
    where (ids is null or m.id = any (ids)) and case whose when 'mine' then m.owner_id = me when 'others' then m.owner_id <> me else true end
      and (at is null or m.id::text > at ->> 1)
    order by m.id::text limit 1001) x;
  return public.sf_call_page('machines', coalesce(docs, '{}'), keys, coalesce((at ->> 0)::integer, 0), public.sf_call_wanted('{}'));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_machines_save(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare had public.sf_machines; m public.sf_machines; fresh boolean; given jsonb;
begin
  perform public.sf_call_start($1);
  given := (select coalesce(jsonb_object_agg(e.key, e.value), '{}') from jsonb_each($1) e
    where e.key in ('name', 'name_tag', 'platform', 'device_key', 'device_key_tag', 'seal_key', 'accounts'));
  select * into had from public.sf_machines where id = ($1 ->> 'id')::uuid and owner_id = (select auth.uid()) for update;
  fresh := not found;
  if fresh then
    -- A change to one that isn't there, or is another person's: a new machine has both of these.
    if $1 ->> 'revision' is not null or $1 ->> 'name' is null or $1 ->> 'platform' is null then
      perform public.sf_call_refuse('not_found', 'There is no such machine.');
    end if;
    m := jsonb_populate_record(null::public.sf_machines, given || jsonb_build_object('id', $1 -> 'id'));
    begin
      insert into public.sf_machines (id, name, name_tag, platform, device_key, device_key_tag, seal_key, accounts, accounts_at)
      values (m.id, m.name, m.name_tag, m.platform, m.device_key, m.device_key_tag, m.seal_key, m.accounts, case when m.accounts is not null then now() end);
    exception when unique_violation then
      perform public.sf_call_refuse('not_found', 'There is no such machine.');
    end;
  else
    perform public.sf_call_machine(had.id);
    m := jsonb_populate_record(had, given);
    if public.sf_call_revision(m) <> public.sf_call_revision(had) and $1 ->> 'revision' <> public.sf_call_revision(had) then
      perform public.sf_call_refuse('conflict', 'It was changed in the meantime. Read it again.');
    end if;
    if m is distinct from had or given ? 'accounts' then
      update public.sf_machines set name = m.name, name_tag = m.name_tag, platform = m.platform, device_key = m.device_key, device_key_tag = m.device_key_tag,
        seal_key = m.seal_key, accounts = m.accounts, accounts_at = case when given ? 'accounts' then now() else accounts_at end where id = m.id;
    end if;
  end if;
  return jsonb_build_object('revision', public.sf_call_revision(m));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Only half of the operation: Supabase Auth ends the person's other sign-ins, which sf-api asks for right after. So
-- discovery gives no direct way to this one.
create or replace function public.sf_api_machines_rm(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  update public.sf_machines set revoked_at = now() where id = ($1 ->> 'id')::uuid and owner_id = (select auth.uid()) and revoked_at is null;
  if not found and not exists (select 1 from public.sf_machines where id = ($1 ->> 'id')::uuid and owner_id = (select auth.uid())) then
    perform public.sf_call_refuse('not_found', 'There is no such machine.');
  end if;
  return '{}';
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- What sf-api's live gives: the topics of what was asked for, each checked to be the caller's, and when that runs out. A
-- project whose live updates are served elsewhere (sf_private.live) adds the address and the ticket, which its caller can't
-- ask for alone: it would be signed for any topic.
create or replace function public.sf_live_for(asked jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' set timezone = 'UTC' as $$
declare
  me uuid := (select auth.uid());
  topics jsonb;
  place jsonb;
begin
  perform public.sf_check_signin();
  if asked ->> 'machine' is not null and not public.sf_machine_ok((asked ->> 'machine')::uuid) then
    perform public.sf_call_refuse('denied', 'This machine is not yours, or was removed.');
  end if;
  topics := jsonb_strip_nulls(jsonb_build_object('machine', 'sf:' || (asked ->> 'machine')::uuid,
    'replies', case when (asked ->> 'replies')::boolean then 'sf-replies:' || me end, 'screen', 'sf-screen:' || me || ':' || (asked ->> 'screen')));
  if (asked ->> 'moved')::boolean then
    topics := topics || (select jsonb_object_agg(case when t like 'app-team:%' then 'moved:' || substr(t, 10) else 'moved' end, t) from unnest(public.app_topics()) t);
  end if;
  if to_regprocedure('sf_private.live(jsonb)') is not null then
    execute 'select sf_private.live($1)' into place using topics;
  end if;
  return jsonb_build_object('topics', topics, 'expires', to_timestamp(((select auth.jwt()) ->> 'exp')::bigint)) || coalesce(place, '{}');
end $$;
revoke execute on function public.sf_live_for(jsonb) from public, anon;
grant execute on function public.sf_live_for(jsonb) to authenticated;
create or replace function public.sf_api_live(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
begin
  perform public.sf_call_start($1);
  return public.sf_live_for($1);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- The one call of a machine where nothing happens, so it is the one that has to stay cheap: each lookup by an index.
create or replace function public.sf_api_beat(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' set timezone = 'UTC' as $$
declare me uuid := (select auth.uid()); m uuid; busy jsonb := nullif($1 -> 'load', 'null'); moved jsonb := nullif($1 -> 'progress', 'null');
begin
  perform public.sf_call_start($1);
  m := ($1 ->> 'machine')::uuid;
  perform public.sf_call_machine(m);
  if busy is not null then
    update public.sf_machines set last_seen = now(), load_at = now(), cpus = (busy ->> 'cpus')::smallint, load1 = (busy ->> 'load1')::real,
      mem_free_pct = (busy ->> 'mem_free_pct')::smallint where id = m;
  end if;
  if jsonb_array_length(moved) > 0 then
    update public.sf_sessions s set progress = case when p ? 'progress' then p ->> 'progress' else s.progress end,
      progress_at = case when p ? 'progress_at' then (p ->> 'progress_at')::timestamptz else s.progress_at end
    from jsonb_array_elements(moved) p
    where s.id = p ->> 'id' and s.owner_id = me
      and s.id = any (array(select x ->> 'id' from jsonb_array_elements(moved) x)); -- as in sf_call_records
  end if;
  return jsonb_build_object('now', clock_timestamp(),
    'waiting', exists (select 1 from public.sf_commands c where c.owner_id = me and c.target_machine = m and c.status = 'queued'));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Written out for each call, with only the filters it has and only the columns it asks for: one statement with
-- every filter in it would be planned for none of them.
create or replace function public.sf_api_ls(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare
  cols text[] := array['id', 'owner_id', 'machine_id', 'agent', 'account', 'native_id', 'meta', 'line_count', 'size_bytes', 'imported', 'created_at', 'updated_at',
    'synced_at', 'deleted_at', 'chunks', 'prune_chunks', 'state', 'state_at', 'host_machine', 'progress', 'progress_at', 'team_id', 'project'];
  at jsonb; wanted integer; given integer; want text[]; docs jsonb[]; keys jsonb[]; ranked text; fit text := '';
begin
  perform public.sf_call_start($1);
  at := ($1 ->> 'next')::jsonb;
  given := coalesce((at ->> 0)::integer, 0);
  wanted := public.sf_call_wanted($1);
  want := public.sf_call_list($1 -> 'fields');
  if $1 ->> 'ids' is not null then fit := fit || ' and s.id = any ($2)'; end if;
  if $1 ->> 'machines' is not null then fit := fit || ' and s.machine_id = any ($3)'; end if;
  if $1 ->> 'states' is not null then fit := fit || ' and s.state = any ($4)'; end if;
  if $1 ->> 'whose' = 'mine' then fit := fit || ' and s.owner_id = $5'; end if;
  if $1 ->> 'whose' = 'others' then fit := fit || ' and s.owner_id <> $5'; end if;
  if $1 ->> 'not_machine' is not null then fit := fit || ' and s.machine_id <> ($1 ->> ''not_machine'')::uuid'; end if;
  if $1 ->> 'agent' is not null then fit := fit || ' and s.agent = $1 ->> ''agent'''; end if;
  if $1 ->> 'account' is not null then fit := fit || ' and s.account = $1 ->> ''account'''; end if;
  if $1 ->> 'updated_since' is not null then fit := fit || ' and s.updated_at >= ($1 ->> ''updated_since'')::timestamptz'; end if;
  if $1 ->> 'state_since' is not null then fit := fit || ' and s.state_at >= ($1 ->> ''state_since'')::timestamptz'; end if;
  if $1 ->> 'native_id' is not null then fit := fit || ' and s.native_id = $1 ->> ''native_id'''; end if;
  if $1 ->> 'moved_since' is not null then
    fit := fit || ' and (s.progress_at > ($1 ->> ''moved_since'')::timestamptz or (s.state = ''running'' and s.state_at > ($1 ->> ''moved_since'')::timestamptz))';
  end if;
  if ($1 ->> 'needs')::boolean then fit := fit || ' and s.progress like ''%"needs":%'''; end if;
  if ($1 ->> 'stored')::boolean then fit := fit || ' and (s.chunks is not null or s.prune_chunks is not null)'; end if;
  ranked := case coalesce($1 ->> 'order', 'id') when 'id' then null when 'updated' then 's.updated_at' when 'state' then 'coalesce(s.state_at, ''-infinity'')' else '' end;
  if ranked = '' then perform public.sf_call_refuse('invalid', 'order is id, updated or state.'); end if;
  if at is not null then
    fit := fit || case when ranked is null then ' and (s.id || '''') > ($6 #>> ''{1,0}'')' else format(' and (%s, s.id) < (($6 #>> ''{1,1}'')::timestamptz, $6 #>> ''{1,0}'')', ranked) end;
  end if;
  -- A row's empty fields are left out: with a thousand rows they are a fifth of the answer.
  -- By id as an expression: by the column, Postgres would rather walk the primary key through everyone's sessions
  -- to find the caller's in order.
  execute format('select array_agg(x.doc order by x.n), array_agg(x.key order by x.n) from (
      select jsonb_strip_nulls(jsonb_build_object(%s)) as doc, jsonb_build_array(s.id%s) as key, row_number() over () as n
      from (select s.* from public.sf_sessions s where s.deleted_at is %4$s null%5$s order by %3$s limit $7) s) x',
    (select string_agg(format('%L, s.%I', c, c), ', ') from unnest(cols) c where want is null or c = 'id' or c = any (want)),
    ', ' || ranked || '::text', coalesce(ranked || ' desc, s.id desc', '(s.id || '''')'), case when ($1 ->> 'deleted')::boolean then 'not' else '' end, fit)
  into docs, keys
  using $1, public.sf_call_list($1 -> 'ids'), public.sf_call_list($1 -> 'machines')::uuid[], public.sf_call_list($1 -> 'states'), (select auth.uid()), at,
    least(1000, greatest(coalesce(($1 ->> 'page')::integer, 1000), 1), wanted - given) + 1;
  return public.sf_call_page('sessions', coalesce(docs, '{}'), keys, given, wanted, greatest(coalesce(($1 ->> 'page')::integer, 1000), 1));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Writes the records of a batch, which all have to be there or, with `add`, may be new. The columns given are the
-- only ones written: an upload that went by what it read a moment ago would take back the state that sf remote
-- wrote since. Records with the same columns go in one statement.
create or replace function public.sf_call_records(items jsonb, add boolean) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  cols constant text[] := array['id', 'machine_id', 'agent', 'account', 'native_id', 'meta', 'line_count', 'size_bytes', 'imported', 'created_at', 'updated_at',
    'chunks', 'prune_chunks', 'state', 'state_at', 'host_machine', 'progress', 'progress_at'];
  g record;
  -- Looked up by these everywhere: joined to the list instead, Postgres reads all sessions of the person.
  ids text[] := array(select x -> 'record' ->> 'id' from jsonb_array_elements(items) x);
begin
  for g in
    select c.has, e.part, jsonb_agg(e.record order by e.record ->> 'id') as records,
      (select string_agg(quote_ident(k), ', ') from unnest(c.has) k) as names,
      (select string_agg(format('%I = n.%1$I', k), ', ') from unnest(c.has) k where k <> 'id') as set_new,
      (select string_agg(format('%I = excluded.%1$I', k), ', ') from unnest(c.has) k where k <> 'id') as set_excluded
    from (select x -> 'record' as record, coalesce((x ->> 'partial')::boolean, false) as part from jsonb_array_elements(items) x) e
    cross join lateral (select array(select k from unnest(cols) k where e.record ? k and not (e.part and k = 'line_count')) as has) c
    group by c.has, e.part
  loop
    if not add then
      if g.set_new is not null then
        execute format('update public.sf_sessions s set %s from jsonb_populate_recordset(null::public.sf_sessions, $1) n where s.id = n.id and s.id = any ($2) and s.owner_id = (select auth.uid())', g.set_new)
          using g.records, ids;
      end if;
    elsif g.part then
      -- What readers have of it stays as it is until the last part.
      execute format('insert into public.sf_sessions (%s) select %1$s from jsonb_populate_recordset(null::public.sf_sessions, $1) on conflict (id) do nothing', g.names) using g.records;
    else
      execute format('insert into public.sf_sessions (%s, synced_at) select %1$s, now() from jsonb_populate_recordset(null::public.sf_sessions, $1)
        on conflict (id) do update set %s, synced_at = excluded.synced_at', g.names, g.set_excluded) using g.records;
    end if;
  end loop;
  if (select count(*) from public.sf_sessions s where s.id = any (ids) and s.owner_id = (select auth.uid())) < cardinality(ids) then
    raise exception 'sf_not_found: There is no such session.';
  end if;
end $$;

-- A batch of sessions with what was said in them. One statement a table for all of them: session by session is
-- several times slower. It is one transaction, so nobody reads a record before its content.
-- `kept` has the rows that come, to look each up at once: joined with them instead, Postgres may compare every row
-- there with every one that comes, which for a large session takes longer than a request may.
create or replace function public.sf_call_store(items jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  me uuid := (select auth.uid()); ids text[] := array(select x -> 'record' ->> 'id' from jsonb_array_elements(items) x);
  kept jsonb := (select coalesce(jsonb_object_agg(concat_ws(' ', kind, x -> 'record' ->> 'id', (i ->> 'seq')::integer), true), '{}')
    from jsonb_array_elements(items) x, unnest(array['messages', 'steps']) kind, jsonb_array_elements(x -> kind) i);
begin
  perform public.sf_call_records(items, true);
  delete from public.sf_messages m
    using (select x -> 'record' ->> 'id' as id, coalesce((x #>> '{replace,messages,from}')::integer, 0) as a, (x #>> '{replace,messages,to}')::integer as b
      from jsonb_array_elements(items) x where jsonb_typeof(x #> '{replace,messages}') = 'object') r
    where m.session_id = r.id and m.session_id = any (ids) and m.owner_id = me and m.seq >= r.a and (r.b is null or m.seq < r.b)
      and not kept ? ('messages ' || m.session_id || ' ' || m.seq);
  insert into public.sf_messages as m (session_id, seq, body)
    select x -> 'record' ->> 'id', (i ->> 'seq')::integer, i ->> 'body' from jsonb_array_elements(items) x, jsonb_array_elements(x -> 'messages') i order by 1, 2
    on conflict (session_id, seq) do update set body = excluded.body where m.body is distinct from excluded.body;
  delete from public.sf_steps t
    using (select x -> 'record' ->> 'id' as id, coalesce((x #>> '{replace,steps,from}')::integer, 0) as a, (x #>> '{replace,steps,to}')::integer as b
      from jsonb_array_elements(items) x where jsonb_typeof(x #> '{replace,steps}') = 'object') r
    where t.session_id = r.id and t.session_id = any (ids) and t.owner_id = me and t.seq >= r.a and (r.b is null or t.seq < r.b)
      and not kept ? ('steps ' || t.session_id || ' ' || t.seq);
  insert into public.sf_steps as t (session_id, seq, turn, body)
    select x -> 'record' ->> 'id', (i ->> 'seq')::integer, (i ->> 'turn')::integer, i ->> 'body' from jsonb_array_elements(items) x, jsonb_array_elements(x -> 'steps') i order by 1, 2
    on conflict (session_id, seq) do update set turn = excluded.turn, body = excluded.body where (t.turn, t.body) is distinct from (excluded.turn, excluded.body);
end $$;

-- Saves a batch together, and only if that fails one session at a time, to find which one it was.
create or replace function public.sf_call_batch(items jsonb, content boolean) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare x jsonb; saved integer := 0; failed jsonb := '[]'; code text;
begin
  if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items) > 50 then
    perform public.sf_call_refuse('invalid', 'sessions is a list of 50 at most.');
  end if;
  if exists (select 1 from jsonb_array_elements(items) i where i -> 'record' ->> 'id' is null)
    or (select count(*) <> count(distinct i -> 'record' ->> 'id') from jsonb_array_elements(items) i) then
    perform public.sf_call_refuse('invalid', 'Each session has an id, and is there once.');
  end if;
  begin
    if content then perform public.sf_call_store(items); else perform public.sf_call_records(items, false); end if;
    return jsonb_build_object('saved', jsonb_array_length(items), 'failed', failed);
  exception when others then
    -- Not about any one session: the caller sends all of it again.
    if coalesce(public.sf_call_code(sqlstate, sqlerrm), 'busy') = 'busy' then raise; end if;
  end;
  for x in select i from jsonb_array_elements(items) i loop
    begin
      if content then perform public.sf_call_store(jsonb_build_array(x)); else perform public.sf_call_records(jsonb_build_array(x), false); end if;
      saved := saved + 1;
    exception when others then
      code := public.sf_call_code(sqlstate, sqlerrm);
      if coalesce(code, 'busy') = 'busy' then raise; end if;
      -- The policies refuse alike a session that is another person's and a machine that may write none.
      if sqlstate = '42501' and exists (select 1 from public.sf_machines m
          where m.id::text = x -> 'record' ->> 'machine_id' and m.owner_id = (select auth.uid()) and m.revoked_at is null) then
        failed := failed || jsonb_build_object('id', x -> 'record' -> 'id', 'code', 'not_found', 'message', 'There is no such session.');
      else
        failed := failed || jsonb_build_object('id', x -> 'record' -> 'id', 'code', code, 'message',
          case when sqlstate = '42501' then 'Its machine was removed, or is not yours.' else public.sf_call_words(sqlstate, sqlerrm) end);
      end if;
    end;
  end loop;
  return jsonb_build_object('saved', saved, 'failed', failed);
end $$;

create or replace function public.sf_api_store_write(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  return public.sf_call_batch($1 -> 'sessions', true);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_sessions_save(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  return public.sf_call_batch((select coalesce(jsonb_agg(jsonb_build_object('record', s)), '[]') from jsonb_array_elements($1 -> 'sessions') s), false);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- To the trash and back. One that is there already is in the answer too, so the same call again says the same.
create or replace function public.sf_call_trash(q jsonb, bin boolean) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare me uuid := (select auth.uid()); names text[] := public.sf_call_list(q -> 'ids');
begin
  if names is null or cardinality(names) > 1000 then perform public.sf_call_refuse('invalid', 'ids is a list of 1,000 at most.'); end if;
  update public.sf_sessions set deleted_at = case when bin then now() end where id = any (names) and owner_id = me and (deleted_at is null) = bin;
  return jsonb_build_object('ids', (select coalesce(jsonb_agg(s.id order by s.id), '[]') from public.sf_sessions s where s.id = any (names) and s.owner_id = me));
end $$;
create or replace function public.sf_api_rm(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  return public.sf_call_trash($1, true);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;
create or replace function public.sf_api_restore(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  return public.sf_call_trash($1, false);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_sync_prune(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  if not exists (select 1 from public.sf_sessions where id = $1 ->> 'id' and owner_id = (select auth.uid())) then
    perform public.sf_call_refuse('not_found', 'There is no such session.');
  end if;
  return jsonb_build_object('changed', public.sf_prune($1 ->> 'id', $1 ->> 'expected', coalesce(($1 ->> 'finished')::boolean, false)));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- To list a session is not to read it: these are the ones of `ids` whose messages the caller may read, as sf_read
-- and sf_token_scope on sf_messages have it. sf_readable_sessions leaves out a session with none.
create or replace function public.sf_call_readable(ids text[]) returns setof text
language sql stable security invoker set search_path = '' as $$
  select s.id from public.sf_sessions s where s.id = any (ids)
    and (s.owner_id = (select auth.uid()) or s.id in (select public.sf_team_sessions('sf:ReadSession')))
    and ((select public.sf_token_scope()) is null or s.id in (select public.sf_token_sessions('sf:ReadSession')))
$$;

create or replace function public.sf_api_access(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare me uuid := (select auth.uid()); names text[];
begin
  perform public.sf_call_start($1);
  names := public.sf_call_list($1 -> 'sessions');
  return jsonb_build_object('user', jsonb_strip_nulls(jsonb_build_object('id', me, 'email', (select auth.jwt()) ->> 'email'))) || public.sf_directory()
    || case when names is null then '{}' else jsonb_build_object('sessions', (select coalesce(jsonb_agg(s.id order by s.id), '[]') from public.sf_sessions s
      where s.id in (select public.sf_call_readable(names)) and (s.owner_id = me or not coalesce(($1 ->> 'write')::boolean, false)))) end;
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Whether anyone could read every file, whatever the policies say: a switch in Supabase's dashboard. The table
-- that says so is closed to who asks, and this tells nothing else of it.
create or replace function public.sf_files_public() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select b.public from storage.buckets b where b.id = 'sf-traces'), false)
$$;
create or replace function public.sf_api_doctor(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  return jsonb_build_object('warnings', case when public.sf_files_public() then jsonb_build_array(
    'Files in the cloud can be downloaded by anyone: in Supabase, Storage > sf-traces > Edit bucket, turn off "Public bucket".') else '[]' end);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- The steps of a session, for its owner and for a teammate who holds sf:ReadTranscript, which is asked and logged
-- each time (sf_team_read): the policy on sf_steps shows them to the owner alone. When they may not, one row with
-- nothing in it, which is no error, so that the refusal stays in the log.
create or replace function public.sf_steps_of(session text, after integer default null, before integer default null, newest boolean default false, n integer default 1000)
returns table (seq integer, turn integer, body text)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if public.sf_team_read(session, 'sf:ReadTranscript') is null then
    return query select null::integer, null::integer, null::text;
    return;
  end if;
  return query
    with near as materialized (
      select t.seq, octet_length(t.body) as size from public.sf_steps t
      where t.session_id = session and (after is null or t.seq > after) and (before is null or t.seq < before)
      order by case when newest then -t.seq else t.seq end limit least(n, 1001)
    ), fit as materialized (select near.seq, sum(near.size) over (order by case when newest then -near.seq else near.seq end) - near.size as ahead from near)
    select t.seq, t.turn, t.body from public.sf_steps t join fit on fit.seq = t.seq where t.session_id = session and fit.ahead <= 950000;
end $$;

create or replace function public.sf_api_store_read(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  sid text := $1 ->> 'id'; newest boolean; at jsonb; given integer; wanted integer; n integer; key integer; docs jsonb[]; keys jsonb[];
begin
  perform public.sf_call_start($1);
  newest := coalesce($1 ->> 'order', 'oldest') = 'newest';
  at := ($1 ->> 'next')::jsonb;
  given := coalesce((at ->> 0)::integer, 0);
  key := (at ->> 1)::integer;
  wanted := public.sf_call_wanted($1);
  n := least(1000, wanted - given) + 1;
  if not exists (select 1 from public.sf_sessions where id = sid) then perform public.sf_call_refuse('not_found', 'There is no such session.'); end if;
  if $1 ->> 'what' = 'steps' then
    select array_agg(jsonb_build_object('seq', x.seq, 'turn', x.turn, 'body', x.body) order by x.o), array_agg(to_jsonb(x.seq) order by x.o) into docs, keys from (
      select t.*, case when newest then -t.seq else t.seq end as o
      from public.sf_steps_of(sid, case when not newest then key end, case when newest then key end, newest, n) t) x;
    if docs[1] -> 'seq' = 'null' then
      return public.sf_call_denied('You may not read what this session did, only what was said. Your team decides: it takes sf:ReadTranscript.');
    end if;
  elsif $1 ->> 'what' = 'messages' then
    if not exists (select public.sf_call_readable(array[sid])) then perform public.sf_call_refuse('denied', 'You may see that this session is there, not what was said in it.'); end if;
    -- The sizes first: a thousand long messages would be read only to be left for the next part.
    with near as materialized (
      select m.seq, octet_length(m.body) as size, case when newest then -m.seq else m.seq end as o from public.sf_messages m
      where m.session_id = sid and (key is null or case when newest then m.seq < key else m.seq > key end) order by o limit n
    ), fit as materialized (select near.seq, near.o, sum(near.size) over (order by near.o) - near.size as ahead from near)
    select array_agg(jsonb_build_object('seq', m.seq, 'body', m.body) order by fit.o), array_agg(to_jsonb(m.seq) order by fit.o) into docs, keys
      from fit join public.sf_messages m on m.session_id = sid and m.seq = fit.seq where fit.ahead <= 950000;
  else
    perform public.sf_call_refuse('invalid', 'what is messages or steps.');
  end if;
  return public.sf_call_page('rows', coalesce(docs, '{}'), keys, given, wanted);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- `vector` is no field of the API: sf-api makes it from the text and adds it. Without one this searches by words.
create or replace function public.sf_api_store_search(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  if coalesce(length($1 ->> 'text'), 0) not between 1 and 1000 then perform public.sf_call_refuse('invalid', 'A search is 1 to 1,000 characters.'); end if;
  return jsonb_build_object('mode', case when $1 ->> 'vector' is null then 'keyword' else 'hybrid' end, 'hits', (
    select coalesce(jsonb_agg(to_jsonb(h) order by h.score desc, h.session_id), '[]') from public.sf_hybrid_search($1 ->> 'text', ($1 ->> 'vector')::extensions.halfvec(384),
      public.sf_call_wanted($1, 20), $1 ->> 'agent', $1 ->> 'account', public.sf_call_list($1 -> 'machines')::uuid[]) h));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_commands_send(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare me uuid := (select auth.uid()); c public.sf_commands; said jsonb;
begin
  perform public.sf_call_start($1);
  c := jsonb_populate_record(null::public.sf_commands, $1);
  if exists (select 1 from public.sf_commands x where x.id = c.id and coalesce(x.sender_owner, x.owner_id) = me) then return '{}'; end if;
  if c.kind is not null then
    said := public.sf_team_command(c.id, c.target_machine, c.sender_machine, c.kind, c.body, c.sig, c.session_id);
    if said ? 'error' then return public.sf_call_denied(said ->> 'error'); end if;
  else
    insert into public.sf_commands (id, target_machine, sender_machine, sender_browser, body, sig)
    values (c.id, c.target_machine, c.sender_machine, c.sender_browser, c.body, c.sig);
  end if;
  return '{}';
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_commands_take(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare m uuid; names uuid[];
begin
  perform public.sf_call_start($1);
  m := ($1 ->> 'machine')::uuid;
  perform public.sf_call_machine(m);
  names := public.sf_call_list($1 -> 'ids');
  -- As many as one answer takes. The rest wait on, and the next call gives them once these are done.
  return jsonb_build_object('commands', (select coalesce(jsonb_agg(x.doc order by x.created_at, x.id), '[]') from (
    select w.id, w.created_at, sum(octet_length(w.body)) over (order by w.created_at, w.id) - octet_length(w.body) as ahead,
      jsonb_strip_nulls(to_jsonb(w) - array['owner_id', 'updated_at'])
        || case when w.sender_owner is null then '{}' else jsonb_build_object('sender', public.sf_command_sender(w.id)) end as doc
    from (select c.* from public.sf_commands c where c.owner_id = (select auth.uid()) and c.target_machine = m and c.status = 'queued' and (names is null or c.id = any (names))
      order by c.created_at, c.id limit least(public.sf_call_wanted($1, 50), 1000)) w) x where x.ahead = 0 or x.ahead + octet_length(x.doc ->> 'body') <= 800000));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_commands_done(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare me uuid := (select auth.uid()); what text := $1 ->> 'status';
begin
  perform public.sf_call_start($1);
  if what = 'withdrawn' then
    delete from public.sf_commands where id = ($1 ->> 'id')::uuid and coalesce(sender_owner, owner_id) = me and status = 'queued';
  elsif what in ('done', 'rejected', 'failed', 'expired') then
    update public.sf_commands set status = what, result = $1 ->> 'result', result_sig = $1 ->> 'result_sig', updated_at = now()
      where id = ($1 ->> 'id')::uuid and owner_id = me and status = 'queued';
  else
    perform public.sf_call_refuse('invalid', 'status is done, rejected, failed, expired or withdrawn.');
  end if;
  return jsonb_build_object('changed', found);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_live_send(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare m uuid;
begin
  perform public.sf_call_start($1);
  if jsonb_typeof($1 -> 'events') is distinct from 'array' then perform public.sf_call_refuse('invalid', 'events is a list.'); end if;
  for m in select distinct (e ->> 'machine_id')::uuid from jsonb_array_elements($1 -> 'events') e loop
    perform public.sf_call_machine(m);
  end loop;
  -- In the order given, which is the order they are numbered in.
  insert into public.sf_live (id, session_id, machine_id, body, sig, reader, reader_machine)
    select (e ->> 'id')::uuid, e ->> 'session_id', (e ->> 'machine_id')::uuid, e ->> 'body', e ->> 'sig', (e ->> 'reader')::uuid, (e ->> 'reader_machine')::uuid
    from jsonb_array_elements($1 -> 'events') with ordinality x(e, i) order by x.i
    on conflict (id) do nothing;
  return '{}';
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_replies(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare me uuid := (select auth.uid()); at jsonb; given integer; names text[]; asked uuid[]; mine uuid; docs jsonb[]; keys jsonb[]; said jsonb := '[]';
begin
  perform public.sf_call_start($1);
  at := ($1 ->> 'next')::jsonb;
  given := coalesce((at ->> 0)::integer, 0);
  if $1 ->> 'browser' is not null then
    -- Its own alone: the policy shows no other person's, and what it sent only it can read.
    select array_agg(x.doc order by x.created_at, x.id), array_agg(jsonb_build_array(x.created_at, x.id) order by x.created_at, x.id) into docs, keys from (
      select c.created_at, c.id, jsonb_strip_nulls(to_jsonb(c) - array['owner_id', 'updated_at']) as doc from public.sf_commands c
      where c.owner_id = me and c.sender_browser = ($1 ->> 'browser')::uuid and c.created_at > coalesce(($1 ->> 'since')::timestamptz, '-infinity')
        and (at is null or (c.created_at, c.id) > ((at -> 1 ->> 0)::timestamptz, (at -> 1 ->> 1)::uuid))
      order by c.created_at, c.id limit 1001) x;
    return jsonb_build_object('events', '[]'::jsonb) || public.sf_call_page('commands', coalesce(docs, '{}'), keys, given, public.sf_call_wanted('{}'));
  end if;
  names := public.sf_call_list($1 -> 'sessions');
  asked := public.sf_call_list($1 -> 'commands');
  mine := ($1 ->> 'reader_machine')::uuid;
  if at is null and asked is not null then
    select coalesce(jsonb_agg(jsonb_strip_nulls(to_jsonb(c) - array['owner_id', 'updated_at']) order by c.created_at, c.id), '[]') into said
      from public.sf_commands c where c.id = any (asked);
    if octet_length(said::text) > 900000 then perform public.sf_call_refuse('too_large', 'That is more than one answer takes. Ask about fewer commands.'); end if;
  end if;
  if ($1 ->> 'last')::integer = 0 then
    return jsonb_build_object('commands', said, 'events', '[]'::jsonb, 'seq', coalesce((select max(e.seq) from unnest(names) s(id) cross join lateral (
      select l.seq from public.sf_live l where l.session_id = s.id and ($1 ->> 'machine' is null or l.machine_id = ($1 ->> 'machine')::uuid)
        and case when mine is null then l.owner_id = me and l.reader is null else l.reader = me and l.reader_machine = mine end
      order by l.seq desc limit 1) e), 0));
  end if;
  -- The caller's own events and the copies sealed for them are looked up apart, each by its index.
  with found as materialized (
    select e.id, e.seq, e.size from unnest(names) s(id) cross join lateral (
      select l.id, l.seq, octet_length(l.body) as size from public.sf_live l
      where mine is null and l.owner_id = me and l.reader is null and l.session_id = s.id
        and l.seq > coalesce(($1 ->> 'after')::bigint, 0) and ($1 ->> 'before' is null or l.seq < ($1 ->> 'before')::bigint)
        and ($1 ->> 'machine' is null or l.machine_id = ($1 ->> 'machine')::uuid)
      order by l.seq desc limit ($1 ->> 'last')::integer) e
    union all
    select r.id, r.seq, r.size from (
      select l.id, l.seq, octet_length(l.body) as size, row_number() over (partition by l.session_id order by l.seq desc) as n from public.sf_live l
      where mine is not null and l.reader = me and l.reader_machine = mine and (names is null or l.session_id = any (names))
        and l.seq > coalesce(($1 ->> 'after')::bigint, 0) and ($1 ->> 'before' is null or l.seq < ($1 ->> 'before')::bigint)
        and ($1 ->> 'machine' is null or l.machine_id = ($1 ->> 'machine')::uuid)) r
      where $1 ->> 'last' is null or r.n <= ($1 ->> 'last')::integer
  ), near as materialized (select * from found where at is null or found.seq > (at ->> 1)::bigint order by found.seq limit 1001),
  fit as materialized (select near.id, sum(near.size) over (order by near.seq) - near.size as ahead from near)
  select array_agg(jsonb_strip_nulls(to_jsonb(l) - 'owner_id') order by l.seq), array_agg(to_jsonb(l.seq) order by l.seq) into docs, keys
    from fit join public.sf_live l on l.id = fit.id where fit.ahead <= 950000 - octet_length(said::text);
  return jsonb_build_object('commands', said) || public.sf_call_page('events', coalesce(docs, '{}'), keys, given, public.sf_call_wanted('{}'));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- ---- Files (optional group) ----
-- The files are in Storage, which only sf-api or the local provider can make a link to: here is who may have which. What
-- these three answer is for them: whose folder it is, and the names in it.

create or replace function public.sf_api_files(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare at jsonb; given integer; wanted integer; docs jsonb[]; keys jsonb[];
begin
  perform public.sf_call_start($1);
  at := ($1 ->> 'next')::jsonb;
  given := coalesce((at ->> 0)::integer, 0);
  wanted := public.sf_call_wanted($1);
  select array_agg(to_jsonb(f) order by f.updated_at desc, f.id), array_agg(jsonb_build_array(f.updated_at, f.id) order by f.updated_at desc, f.id) into docs, keys from (
    select * from public.sf_files x where ($1 ->> 'session_id' is null or x.session_id = $1 ->> 'session_id')
      and (at is null or x.updated_at < (at -> 1 ->> 0)::timestamptz or (x.updated_at = (at -> 1 ->> 0)::timestamptz and x.id > at -> 1 ->> 1))
    order by x.updated_at desc, x.id limit least(1001, wanted - given)) f;
  return public.sf_call_page('files', coalesce(docs, '{}'), keys, given, wanted);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- The names sent with a request about a session's files, each what sf writes: they become a path.
create or replace function public.sf_call_names(q jsonb) returns text[]
language plpgsql stable set search_path = '' as $$
declare names text[] := public.sf_call_list(q -> 'names');
begin
  if q ->> 'what' is null or q ->> 'what' not in ('transcript', 'documents') then perform public.sf_call_refuse('invalid', 'what is transcript or documents.'); end if;
  if cardinality(names) > 1000 then perform public.sf_call_refuse('invalid', 'At most 1,000 files at once.'); end if;
  if exists (select 1 from unnest(names) n where n !~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*$') then perform public.sf_call_refuse('invalid', 'That file has a name sf does not write.'); end if;
  return names;
end $$;
-- A session's files that readers are shown: the transcript's in order, or the documents.
create or replace function public.sf_call_files(s public.sf_sessions, what text) returns text[]
language sql stable security invoker set search_path = '' as $$
  select case when what = 'documents' then array(select distinct f.name from public.sf_files f where f.session_id = s.id)
    when s.chunks like 'p1.%' then array(select jsonb_array_elements_text(substr(s.chunks, 4)::jsonb)) else '{}' end
$$;

create or replace function public.sf_api_files_put(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare names text[]; id text := $1 ->> 'session_id';
begin
  perform public.sf_call_start($1);
  names := public.sf_call_names($1);
  if not coalesce(public.sf_session_writable(id), false) then perform public.sf_call_refuse('not_found', 'There is no such session, or its machine was removed.'); end if;
  if jsonb_array_length(nullif($1 -> 'documents', 'null')) > 0 then
    if exists (select 1 from jsonb_array_elements($1 -> 'documents') d where d ->> 'session_id' is distinct from id) then
      perform public.sf_call_refuse('invalid', 'A document is of another session.');
    end if;
    insert into public.sf_files as f (id, session_id, machine_id, path, name, size_bytes, updated_at)
      select d.id, d.session_id, s.machine_id, d.path, d.name, coalesce(d.size_bytes, 0), coalesce(d.updated_at, now())
      from jsonb_populate_recordset(null::public.sf_files, $1 -> 'documents') d join public.sf_sessions s on s.id = d.session_id
      on conflict on constraint sf_files_pkey do update set path = excluded.path, name = excluded.name, size_bytes = excluded.size_bytes, updated_at = excluded.updated_at;
  end if;
  return jsonb_build_object('owner', (select auth.uid()), 'names', coalesce(to_jsonb(names), '[]'));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_files_get(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare names text[]; s public.sf_sessions; owner uuid; act text := case $1 ->> 'what' when 'documents' then 'sf:ReadFiles' else 'sf:ReadTranscript' end;
begin
  perform public.sf_call_start($1);
  names := public.sf_call_names($1);
  select * into s from public.sf_sessions x where x.id = $1 ->> 'session_id' and x.deleted_at is null;
  if not found then perform public.sf_call_refuse('not_found', 'There is no such session.'); end if;
  owner := public.sf_team_read(s.id, act);
  -- Not raised, so that the refusal stays in the team's log.
  if owner is null then
    return public.sf_call_denied(format('Not allowed: %s on that session; %s.', act, case when s.owner_id = (select auth.uid())
      then 'this token was made without it (sf trust token --action)' else 'a team admin can grant it (sf team grant)' end));
  end if;
  return jsonb_build_object('owner', owner, 'names', to_jsonb(array(
    select f.name from unnest(public.sf_call_files(s, $1 ->> 'what')) with ordinality f(name, i) where (names is null or f.name = any (names)) and f.name ~ '^[A-Za-z0-9_][A-Za-z0-9_.-]*$' order by f.i)));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_files_rm(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare names text[]; s public.sf_sessions;
begin
  perform public.sf_call_start($1);
  names := public.sf_call_names($1);
  select * into s from public.sf_sessions x where x.id = $1 ->> 'session_id' and x.owner_id = (select auth.uid());
  if not found then perform public.sf_call_refuse('not_found', 'There is no such session.'); end if;
  return jsonb_build_object('owner', s.owner_id, 'kept', to_jsonb(array(select n from unnest(names) n where n = any (public.sf_call_files(s, $1 ->> 'what')))));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- A one-time code for a new machine: with the key it brings, from a machine that is in, or without one, from the web app.
create or replace function public.sf_api_pair_create(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' set timezone = 'UTC' as $$
begin
  perform public.sf_call_start($1);
  return jsonb_build_object('expires', case when $1 ->> 'machine' is null then public.app_pair_create($1 ->> 'id', $1 ->> 'auth_hash')
    else public.sf_pair_create($1 ->> 'id', $1 ->> 'auth_hash', $1 ->> 'wrapped_key', ($1 ->> 'machine')::uuid) end);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- A browser's or an app's code, spent by whoever is signed in there. A new machine isn't signed in: sf-api spends its code.
create or replace function public.sf_api_pair_claim(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare r record;
begin
  perform public.sf_call_start($1);
  select * into r from public.app_browser_claim($1 ->> 'id', $1 ->> 'auth', $1 ->> 'name');
  if r.id is null then perform public.sf_call_refuse('denied', 'That code is wrong, used or more than 10 minutes old.'); end if;
  return jsonb_build_object('browser', r.id, 'wrapped_key', r.wrapped_key);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- The policies show a person their own alone, and no browser that was removed.
create or replace function public.sf_api_trust(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare one uuid := ($1 ->> 'browser')::uuid;
begin
  perform public.sf_call_start($1);
  return jsonb_build_object(
    'browsers', (select coalesce(jsonb_agg(to_jsonb(b) order by b.created_at desc, b.id), '[]') from (
      select id, name, machine_id, sig, created_at from public.sf_browsers
      where owner_id = (select auth.uid()) and removed_at is null and (one is null or id = one)
      order by created_at desc, id limit 1000) b),
    'tokens', (select coalesce(jsonb_agg(to_jsonb(t) order by t.created_at desc, t.id), '[]') from (
      select id, name, created_at, last_used_at, scope, app from public.sf_tokens where one is null
      order by created_at desc, id limit 1000) t));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_trust_browser(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' set timezone = 'UTC' as $$
begin
  perform public.sf_call_start($1);
  if $1 ->> 'browser' is null then perform public.sf_call_refuse('invalid', 'The request names no browser.'); end if;
  return jsonb_build_object('expires', public.sf_pair_create($1 ->> 'id', $1 ->> 'auth_hash', $1 ->> 'wrapped_key', ($1 ->> 'machine')::uuid,
    ($1 ->> 'browser')::uuid, $1 ->> 'browser_sig'));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- An app is let in as a browser is: what tells them apart is what the machine signed, which only machines can check.
create or replace function public.sf_api_trust_app(jsonb) returns jsonb
language sql security invoker set search_path = '' as $$ select public.sf_api_trust_browser($1) $$;

create or replace function public.sf_api_trust_rm(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare one uuid := ($1 ->> 'id')::uuid; kind text := $1 ->> 'kind';
begin
  perform public.sf_call_start($1);
  if one is null or kind is null or kind not in ('browser', 'app', 'token') then
    perform public.sf_call_refuse('invalid', 'Say which browser, app or token to remove.');
  end if;
  -- An app's token goes with it: without it, the app can't even read.
  delete from public.sf_tokens where case kind when 'token' then id = one when 'app' then app = one end;
  if kind <> 'token' then perform public.app_browser_remove(one); end if;
  return '{}';
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Teams: each operation is one of the sf_permission_ functions, which decide it and log it. A refusal they give as
-- their answer, so that the audit log keeps it, stays one here (sf_call_denied).
create or replace function public.sf_call_names_of(list jsonb) returns text[]
language sql immutable set search_path = '' as $$ select coalesce(public.sf_call_list(list), '{}') $$;
do $do$
declare op record;
begin
  for op in select * from (values
    ('team', $$case when (q ->> 'access')::boolean then public.app_team_access(t) when q ->> 'unused_days' is null then public.sf_permission_ls(t) else jsonb_build_object('unused', public.sf_permission_unused(t, (q ->> 'unused_days')::integer)) end$$),
    ('team_invite', $$public.sf_permission_member(t, q ->> 'email', m)$$),
    ('team_join', $$public.sf_permission_member(t, 'me', m)$$),
    ('team_put_team', $$public.sf_permission_team(t, m, q ->> 'base', null, q ->> 'domain')$$),
    ('team_put_project', $$public.sf_permission_project(t, q ->> 'project', m, public.sf_call_names_of(q -> 'repos'), public.sf_call_names_of(q -> 'machines'))$$),
    ('team_put_session', $$public.sf_permission_session(t, q ->> 'session', m, (q ->> 'share')::boolean)$$),
    ('team_put_group', $$public.sf_permission_group(t, q ->> 'group', m, q ->> 'parent', public.sf_call_names_of(q -> 'add'), public.sf_call_names_of(q -> 'remove'))$$),
    ('team_put_role', $$public.sf_permission_role(t, q -> 'role', m)$$),
    ('team_put_policy', $$public.sf_permission_policy(t, q -> 'policy', m)$$),
    ('team_put_machine', $$public.sf_permission_machine(t, q ->> 'name', m, (q ->> 'join')::boolean, coalesce((q ->> 'commands')::boolean, false), coalesce((q ->> 'start')::boolean, false))$$),
    ('team_grant', $$public.sf_permission_grant(t, q ->> 'who', q ->> 'role', q ->> 'on', m, coalesce((q ->> 'undo')::boolean, false), (q ->> 'until')::timestamptz)$$),
    ('team_rm_team', $$public.sf_permission_team_rm(t, m)$$),
    ('team_rm_member', $$public.sf_permission_member_rm(t, q ->> 'name', m)$$),
    ('team_rm_group', $$public.sf_permission_group_rm(t, q ->> 'name', m)$$),
    ('team_rm_role', $$public.sf_permission_role_rm(t, q ->> 'name', m)$$),
    ('team_rm_project', $$public.sf_permission_project_rm(t, q ->> 'name', m)$$),
    ('team_rm_policy', $$public.sf_permission_policy_rm(t, q ->> 'name', m)$$),
    ('team_check', $$public.sf_permission_check(q ->> 'action', q ->> 'resource', q ->> 'as')$$),
    ('team_log', $$jsonb_build_object('entries', (select coalesce(jsonb_agg(to_jsonb(l)), '[]') from public.sf_permission_log(t, least(coalesce((q ->> 'limit')::integer, 50), 1000)) l))$$)
  ) x(name, answer) loop
    execute format($f$
      create or replace function public.sf_api_%s(jsonb) returns jsonb
      language plpgsql security invoker set search_path = '' set timezone = 'UTC' as $$
      declare q jsonb := $1; t text := $1 ->> 'team'; m uuid; said jsonb;
      begin
        perform public.sf_call_start($1);
        m := ($1 ->> 'machine')::uuid;
        said := %s;
        if said ->> 'error' is not null then return public.sf_call_denied(said ->> 'error'); end if;
        return said;
      exception when others then
        perform public.sf_call_failed(sqlstate, sqlerrm);
        raise;
      end $$ $f$, op.name, op.answer);
  end loop;
end $do$;

create or replace function public.sf_api_skills(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare at jsonb; docs jsonb[]; keys jsonb[];
begin
  perform public.sf_call_start($1);
  at := ($1 ->> 'next')::jsonb;
  select array_agg(x.doc order by x.name), array_agg(to_jsonb(x.name) order by x.name) into docs, keys from (
    select k.name, jsonb_build_object('name', k.name, 'description', k.description, 'version', k.version, 'updated_at', k.updated_at,
      'deleted_at', k.deleted_at, 'machine_id', k.machine_id) as doc
    from public.sf_skills k
    where k.owner_id = (select auth.uid()) and (k.deleted_at is not null) = coalesce(($1 ->> 'deleted')::boolean, false) and (at is null or k.name > at ->> 1)
    order by k.name limit 1001) x;
  return public.sf_call_page('skills', coalesce(docs, '{}'), keys, coalesce((at ->> 0)::integer, 0), public.sf_call_wanted('{}'));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_skills_show(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare me uuid := (select auth.uid()); cur public.sf_skills; old public.sf_skill_versions; n integer; skill jsonb;
begin
  perform public.sf_call_start($1);
  n := ($1 ->> 'version')::integer;
  select * into cur from public.sf_skills k where k.owner_id = me and k.name = $1 ->> 'name';
  -- A removed one is read only by the number of a version.
  if not found or (cur.deleted_at is not null and n is null) then
    perform public.sf_call_refuse('not_found', format('No skill "%s". sf skills lists them.', $1 ->> 'name'));
  end if;
  if n is null or n = cur.version then
    skill := to_jsonb(cur) - 'owner_id' - 'session_id' - 'created_at';
  else
    select * into old from public.sf_skill_versions v where v.owner_id = me and v.name = cur.name and v.version = n;
    if not found then
      perform public.sf_call_refuse('not_found', format('%s has no version %s (it is at %s; the last 20 are kept).', cur.name, n, cur.version));
    end if;
    skill := to_jsonb(old) - 'owner_id' - 'session_id' || jsonb_build_object('deleted_at', cur.deleted_at);
  end if;
  return jsonb_build_object('skill', skill || jsonb_build_object('revision', cur.version::text), 'versions', (
    select coalesce(jsonb_agg(jsonb_build_object('version', v.version, 'updated_at', v.updated_at) order by v.version desc), '[]')
    from public.sf_skill_versions v where v.owner_id = me and v.name = cur.name));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- What it is given is redacted already: by the machine, or by sf-api for the web app.
create or replace function public.sf_api_skills_save(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare cur public.sf_skills; v integer; base integer;
begin
  perform public.sf_call_start($1);
  if not coalesce(($1 ->> 'replace')::boolean, false) then
    base := coalesce($1 ->> 'revision', '0')::integer;
  end if;
  select * into cur from public.sf_skills k where k.owner_id = (select auth.uid()) and k.name = $1 ->> 'name' for update;
  -- The same again, after an answer that was lost, is no conflict.
  if found and cur.deleted_at is null and cur.body = $1 ->> 'body' and cur.description = $1 ->> 'description' then v := cur.version;
  else v := public.sf_skill_save($1 ->> 'name', $1 ->> 'description', $1 ->> 'body', ($1 ->> 'machine')::uuid, null, base);
  end if;
  return jsonb_build_object('version', v, 'revision', v::text);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Removes one, or brings it back.
create or replace function public.sf_call_skill(q jsonb, gone boolean) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare cur public.sf_skills;
begin
  select * into cur from public.sf_skills k where k.owner_id = (select auth.uid()) and k.name = q ->> 'name' for update;
  if not found then
    perform public.sf_call_refuse('not_found', format(case when gone then 'No skill "%s". sf skills lists them.' else 'No removed skill "%s".' end, q ->> 'name'));
  end if;
  if (cur.deleted_at is not null) <> gone then
    update public.sf_skills set deleted_at = case when gone then now() end, machine_id = (q ->> 'machine')::uuid where owner_id = cur.owner_id and name = cur.name;
  end if;
  return jsonb_build_object('revision', cur.version::text);
end $$;
create or replace function public.sf_api_skills_rm(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  return public.sf_call_skill($1, true);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;
create or replace function public.sf_api_skills_restore(jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
begin
  perform public.sf_call_start($1);
  return public.sf_call_skill($1, false);
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Pages for the web app (optional group): each is one of the app_ functions below.
create or replace function public.sf_api_app_now(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
begin
  perform public.sf_call_start($1);
  return jsonb_build_object('sessions', public.app_now($1 ->> 'team', $1 ->> 'project'));
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;
create or replace function public.sf_api_app_session(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
declare shown jsonb;
begin
  perform public.sf_call_start($1);
  shown := public.app_session($1 ->> 'id', public.sf_call_wanted($1, 20), ($1 ->> 'before')::integer);
  if shown is null then perform public.sf_call_refuse('not_found', 'There is no such session.'); end if;
  return shown;
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;
create or replace function public.sf_api_app_activity(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
begin
  perform public.sf_call_start($1);
  return public.app_machine_activity();
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

create or replace function public.sf_api_app_projects(jsonb) returns jsonb
language plpgsql stable security invoker set search_path = '' set timezone = 'UTC' as $$
begin
  perform public.sf_call_start($1);
  return public.app_projects($1 ->> 'key');
exception when others then
  perform public.sf_call_failed(sqlstate, sqlerrm);
  raise;
end $$;

-- Only for people who are signed in. By name, so that one added above is covered without a word.
do $$
declare f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p where p.pronamespace = 'public'::regnamespace
      and (p.proname like 'sf\_api\_%' or p.proname like 'sf\_call\_%' or p.proname in ('sf_steps_of', 'sf_files_public')) loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

-- ---- The web app (web/) ----

-- What only the web app calls starts with app_. The rest it asks the operations above, as sf does.

-- The dashboard follows sessions live: when one moves, a nudge goes to its
-- owner's channel, and to its team's. As with sf's own nudges, only the fact goes through
-- Realtime; the page then reads the session itself, under its own access. The uploader
-- writes the messages first and the session row last, so by then they are there.
-- One nudge a channel for the whole statement, however many sessions it moved: a change to a
-- project moves tens of thousands at once, and a page needs to hear of it once. A team hears
-- only of its members' sessions: the team a writer sent is put right after this
-- (sf_place_changed), and must not reach a team's pages before.
create or replace function public.app_session_moved() returns trigger
language plpgsql security definer set search_path = '' as $$
declare changed jsonb;
begin
  if tg_op = 'UPDATE' then
    select jsonb_agg(jsonb_build_object('id', m.id, 'owner', m.owner_id, 'team', m.team_id)) into changed
    from moved m join was w on w.id = m.id where w.* is distinct from m.*;
  else
    select jsonb_agg(jsonb_build_object('id', m.id, 'owner', m.owner_id, 'team', m.team_id)) into changed from moved m;
  end if;
  -- Which ones goes only to their owner: a teammate may not be allowed to see them all.
  perform public.sf_tell(jsonb_agg(x.notice || '{"event":"moved"}'))
  from (select jsonb_build_object('to', jsonb_build_array(c.owner), 'topic', 'app:' || c.owner, 'payload', jsonb_build_object('sessions', jsonb_agg(c.id))) as notice
      from jsonb_to_recordset(changed) c(id text, owner uuid, team uuid) group by c.owner
    union all
    select jsonb_build_object('to', (select jsonb_agg(mm.user_id) from public.sf_members mm where mm.team_id = t.team and mm.joined_at is not null), 'topic', 'app-team:' || t.team, 'payload', '{}'::jsonb)
    from (select distinct c.team from jsonb_to_recordset(changed) c(id text, owner uuid, team uuid)
      where exists (select 1 from public.sf_members mm where mm.team_id = c.team and mm.user_id = c.owner and mm.joined_at is not null)) t) x
  having count(*) > 0;
  return null;
exception when others then
  return null; -- never let a nudge stop an upload
end $$;
revoke execute on function public.app_session_moved() from public, anon, authenticated;
drop trigger if exists app_session_new on public.sf_sessions;
create trigger app_session_new after insert on public.sf_sessions
  referencing new table as moved for each statement execute function public.app_session_moved();
drop trigger if exists app_session_moved on public.sf_sessions;
create trigger app_session_moved after update on public.sf_sessions
  referencing old table as was new table as moved for each statement execute function public.app_session_moved();

-- The channels a person may listen to: their own, and those of the teams they have joined.
create or replace function public.app_topics() returns text[]
language sql stable security definer set search_path = '' as $$
  select array['app:' || (select auth.uid())::text] || array(
    select 'app-team:' || m.team_id::text from public.sf_members m where m.user_id = (select auth.uid()) and m.joined_at is not null)
  where public.sf_session_live()
$$;
revoke execute on function public.app_topics() from public, anon;
grant execute on function public.app_topics() to authenticated;
do $$
begin
  if to_regclass('realtime.messages') is not null then
    execute 'drop policy if exists app_listen on realtime.messages';
    execute $p$
      create policy app_listen on realtime.messages for select to authenticated using (
        realtime.messages.extension = 'broadcast' and (select public.sf_session_live())
        and (select realtime.topic()) = any ((select public.app_topics())::text[]))
    $p$;
  end if;
end $$;

-- Lets the browser asking in (or the app being connected in it), with a code from one of the person's machines
-- (sf trust browser, sf trust app): its id, and its key, wrapped so that only the code opens it. The machine's signature
-- for it goes on its row. No row for a wrong, used or old code, or for a browser that was let in before.
create or replace function public.app_browser_claim(p_id text, p_auth text, p_name text)
returns table (id uuid, wrapped_key text) language plpgsql security definer set search_path = '' as $$
declare me uuid := (select auth.uid()); r public.sf_pairings;
begin
  perform public.sf_check_signin();
  if public.sf_token_scope() is not null then raise exception 'not signed in'; end if;
  select * into r from public.sf_pair_spend(p_id, p_auth, me);
  if r.id is null then return; end if;
  insert into public.sf_browsers (id, owner_id, name, machine_id, sig)
    values (r.browser, me, coalesce(nullif(left(btrim(p_name), 60), ''), 'Browser'), r.machine_id, r.browser_sig)
    on conflict do nothing;
  if not found then return; end if;
  return query select r.browser, r.wrapped_key;
end $$;
revoke execute on function public.app_browser_claim(text, text, text) from public, anon;
grant execute on function public.app_browser_claim(text, text, text) to authenticated;

-- Removes one of the caller's browsers (Settings in the web app), for good. A function,
-- because the row is then one its owner no longer reads, and Postgres refuses an update
-- of theirs that ends so.
create or replace function public.app_browser_remove(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare me uuid := (select auth.uid());
begin
  perform public.sf_check_signin();
  if public.sf_token_scope() is not null then raise exception 'not signed in'; end if;
  update public.sf_browsers set removed_at = now() where id = p_id and owner_id = me and removed_at is null;
end $$;
revoke execute on function public.app_browser_remove(uuid) from public, anon;
grant execute on function public.app_browser_remove(uuid) to authenticated;

-- The map on the Team's Access page: what each person may do with the team's
-- sessions in each folder. sf_authorize_for answers it for the folder's newest
-- session that isn't theirs, so roles, groups, guardrails and rules on the folder
-- count as they do everywhere else; steering also needs a session on a machine whose
-- owner allows it. A folder nobody has worked in yet is answered as its project.
-- Like sf_permission_ls, it shows everyone only to those who may read the team's
-- permissions, and others themselves; and only sessions the caller can see.
-- "depends" says there are rules on more than the folder (an owner, an
-- address), which no map of folders can show; "more" is how many folders are left out.
create or replace function public.app_team_access(team_name text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare t public.sf_teams := public.sf_my_team(team_name); me uuid := (select auth.uid()); everyone boolean; most constant integer := 16;
begin
  everyone := coalesce((public.sf_permission_ls(t.name) ->> 'full')::boolean, false);
  return (
    with seen as materialized (
      select s.id, s.owner_id, s.project, s.updated_at, coalesce(m.team_commands and m.team_id = t.id and m.revoked_at is null, false) as steers,
        coalesce(nullif(public.sf_folder_name(case when s.meta like 'p1.%' then public.sf_json(s.meta) ->> 'cwd' end), ''), 'No folder') as folder
      from public.sf_sessions s left join public.sf_machines m on m.id = coalesce(s.host_machine, s.machine_id)
      where s.team_id = t.id and s.deleted_at is null and (s.owner_id = me or s.id in (select public.sf_team_sessions('sf:ListSessions')))),
    owned as materialized (
      select project, folder, owner_id, count(*) as n, max(updated_at) as at, (array_agg(id order by updated_at desc))[1] as newest,
        (array_agg(id order by updated_at desc) filter (where steers))[1] as steerable
      from seen group by project, folder, owner_id),
    everywhere as (
      select project, folder, sum(n) as n from owned group by project, folder
      union all
      select p.name, x.folder, 0 from public.sf_projects p
        cross join lateral unnest(case when cardinality(p.repos) > 0 then p.repos else array['*'] end) x (folder)
        where p.team_id = t.id and not exists (select 1 from owned o where o.project = p.name)),
    folders as materialized (select * from everywhere order by n desc, project, folder limit most),
    people as materialized (
      select m.user_id, m.email from public.sf_members m where m.team_id = t.id and m.joined_at is not null and (everyone or m.user_id = me)),
    may as (
      select p.email, f.project, f.folder, a.can, a.rank, d.d ->> 'sid' as sid
      from people p cross join folders f
      cross join (values (1, 'see', 'sf:ReadSession'), (2, 'read', 'sf:ReadTranscript'), (3, 'steer', 'sf:SendMessage')) a (rank, can, act)
      left join lateral (
        select case when a.can = 'steer' then o.steerable else o.newest end as id from owned o
        where o.project is not distinct from f.project and o.folder = f.folder and o.owner_id <> p.user_id
          and (a.can <> 'steer' or o.steerable is not null)
        order by o.at desc limit 1) other on true
      cross join lateral (select public.sf_authorize_for(p.user_id, a.act, 'sfn:' || t.name || ':' ||
        case when other.id is not null then 'session/' || other.id when f.project is not null then 'project/' || f.project else 'team' end) as d) d
      where d.d ->> 'decision' = 'ALLOW' and (a.can <> 'steer' or other.id is not null))
    select jsonb_build_object(
      'depends', exists (select 1 from public.sf_rules r where r.team_id = t.id and (everyone or r.user_id = me)
        and (r.cond::text like '%:session/%' or exists (select 1 from jsonb_each(r.cond) o, jsonb_object_keys(o.value) k
          where k in ('sf:Owner', 'sf:Path', 'sf:Machine', 'sf:Agent', 'sf:Account', 'sf:MultiFactorAuth', 'sf:SourceIp')))),
      'more', (select count(*) from everywhere) - (select count(*) from folders),
      'folders', coalesce((select jsonb_agg(jsonb_build_object('project', f.project, 'folder', f.folder,
          'owners', coalesce((select jsonb_agg(jsonb_build_object('owner', m.email, 'sessions', o.n) order by o.n desc, m.email)
            from owned o join public.sf_members m on m.team_id = t.id and m.user_id = o.owner_id where o.project is not distinct from f.project and o.folder = f.folder), '[]'))
        order by f.project nulls last, f.n desc, f.folder) from folders f), '[]'),
      'access', coalesce((select jsonb_agg(jsonb_build_object('who', g.email, 'project', g.project, 'folder', g.folder, 'can', g.can, 'as', g.sid) order by g.email, g.project, g.folder)
        from (select email, project, folder, jsonb_agg(can order by rank) as can, (array_agg(sid order by rank desc))[1] as sid
          from may group by email, project, folder) g), '[]')));
end $$;
revoke execute on function public.app_team_access(text) from public, anon;
grant execute on function public.app_team_access(text) to authenticated;

-- When a session asked for what it needs of its person; null when its progress doesn't say.
create or replace function public.app_asked(progress text) returns timestamptz
language plpgsql stable parallel safe set search_path = '' as $$
declare p jsonb;
begin
  p := public.sf_json(progress);
  return case when jsonb_typeof(p -> 'needs') = 'string' then (p ->> 'moved')::timestamptz end;
exception when others then
  return null;
end $$;
revoke execute on function public.app_asked(text) from public, anon;
grant execute on function public.app_asked(text) to authenticated;

-- Only visible dashboard rows need titles, progress or replies. A team
-- also needs the last day of work to find overlaps on a branch.
-- A session that needs something of its person says so in its progress (progress.rs); one left
-- alone for a week has been answered some other way, or never will be. A state that says it runs may never
-- have been taken back, if its session was killed: it counts for two hours, or ten minutes when its machine,
-- which looks every minute, sees no turn (movedAt in cli/src/sync/progress.ts).
drop function if exists public.app_state(text, timestamptz, timestamptz);
-- Without a search_path of its own, so that Postgres puts it into the query: called for each of a
-- person's sessions, it took most of the time of every read of the app. It names every function it calls in full.
create or replace function public.app_state(state text, state_at timestamptz, progress_at timestamptz, progress text) returns text
language sql stable security invoker as $$
  select case
    when progress like '%"needs":%' and public.app_asked(progress) > now() - interval '7 days' then 'waiting'
    when state not in ('waiting','running') and state_at >= progress_at then state
    when state is distinct from 'waiting' and progress_at > now() - interval '2 hours' then 'running'
    when state = 'running' and state_at > now() - case when progress_at is null then interval '10 minutes' else interval '2 hours' end then 'running'
    when state = 'running' or (state = 'waiting' and state_at < now() - interval '7 days') then 'idle'
    else state end
$$;
revoke execute on function public.app_state(text,timestamptz,timestamptz,text) from public, anon;
grant execute on function public.app_state(text,timestamptz,timestamptz,text) to authenticated;

-- A very long message is cut in the middle, as sf-api cuts it.
create or replace function public.app_cut(t text) returns text
language sql immutable parallel safe set search_path = '' as $$
  select case when length(t) > 8000 then left(t, 4000) || E'\n[... ' || length(t) - 8000 || E' characters left out ...]\n' || right(t, 4000) else coalesce(t, '') end
$$;
revoke execute on function public.app_cut(text) from public, anon;
grant execute on function public.app_cut(text) to authenticated;

-- How far a session is, as the app draws it. Its machine wrote it, or whoever has that sign-in:
-- a damaged one shows nothing, and never takes the page of the whole team with it.
create or replace function public.app_progress(progress text) returns jsonb
language plpgsql immutable parallel safe set search_path = '' as $$
declare p jsonb;
begin
  if progress not like 'p1.%' then return null; end if;
  p := public.sf_json(progress);
  return case when coalesce(jsonb_typeof(p -> 'plan'), 'null') in ('array', 'null') and coalesce(jsonb_typeof(p -> 'last'), 'null') in ('string', 'null') then p end;
exception when others then
  return null;
end $$;
revoke execute on function public.app_progress(text) from public, anon;
grant execute on function public.app_progress(text) to authenticated;

-- What a turn did on its way to its last reply, for app_session: each text of the agent's, and each
-- tool in a line. Output stays out, and only the newest are sent, so that a long turn costs little.
-- sf_steps shows a caller their own sessions only, so a teammate's come without.
create or replace function public.app_steps(session text, first_turn integer, last_turn integer) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with rows as materialized (
    select y.turn, y.seq, public.sf_json(y.body) as body from public.sf_steps y
    where y.session_id = session and y.turn between first_turn and last_turn and y.body like 'p1.[%'
    order by y.seq desc limit 60
  ), steps as (
    select r.turn, r.seq, e.at, e.step from rows r cross join lateral jsonb_array_elements(r.body) with ordinality e(step, at)
    where e.step ->> 'kind' in ('message', 'tool_call')
    order by r.seq desc, e.at desc limit 400
  )
  select coalesce(jsonb_agg(case when s.step ->> 'kind' = 'message'
      then jsonb_build_object('turn', s.turn, 'ts', s.step ->> 'ts', 'text', public.app_cut(s.step ->> 'text'))
      else jsonb_build_object('turn', s.turn, 'ts', s.step ->> 'ts', 'tool', s.step ->> 'name', 'on', left(case jsonb_typeof(s.step -> 'input')
        when 'object' then coalesce(s.step #>> '{input,command}', s.step #>> '{input,file_path}', s.step #>> '{input,description}', s.step #>> '{input,pattern}',
          s.step #>> '{input,query}', s.step #>> '{input,url}', s.step #>> '{input,path}')
        when 'string' then substring(s.step ->> 'input' from '\*\*\* (?:Update|Add|Delete) File: ([^\n]+)') end, 160)) end
    order by s.seq, s.at), '[]') from steps s
$$;
revoke execute on function public.app_steps(text, integer, integer) from public, anon;
grant execute on function public.app_steps(text, integer, integer) to authenticated;

create or replace function public.app_now(team_name text default null, project_name text default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with directory as materialized (select case when team_name is not null then public.sf_directory() end as names),
  candidates as (
    select s.id, s.owner_id, s.updated_at, public.app_state(s.state, s.state_at, s.progress_at, s.progress) as current_state
    from public.sf_sessions s
    where s.deleted_at is null and s.meta like 'p1.%'
      and case when team_name is null then s.owner_id = (select auth.uid())
        else s.team_id in (select key::uuid from directory, jsonb_each_text(names -> 'teams') where value = team_name)
          and (project_name is null or s.project = project_name) end
  ), visible as (
    select id, current_state from candidates where current_state in ('running','waiting','error')
    union all
    (select id, current_state from candidates where team_name is null and coalesce(current_state,'idle') not in ('running','waiting','error')
      order by updated_at desc, id desc limit 6)
    union all
    select id, current_state from (
      select *, row_number() over (partition by owner_id order by updated_at desc, id desc) as rn
      from candidates where team_name is not null and coalesce(current_state,'idle') not in ('running','waiting','error')
    ) r where rn <= 2 or updated_at >= now() - interval '1 day'
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id, 'agent', s.agent, 'account', s.account, 'machine', coalesce(m.name, 'unknown'),
    'state', v.current_state, 'updated_at', s.updated_at,
    'title', public.sf_json(s.meta) ->> 'title', 'folder', public.sf_json(s.meta) ->> 'cwd',
    'branch', public.sf_json(s.meta) ->> 'gitBranch',
    'team', team_name, 'project', s.project,
    'owner', case when s.owner_id <> (select auth.uid()) then (select names -> 'people' from directory) ->> s.owner_id::text end,
    'attach', case when s.owner_id = (select auth.uid()) and m.platform <> 'web' then 'sf attach ' || s.id end,
    'progress', public.app_progress(s.progress),
    'last_message', case when team_name is null then (select right(public.sf_text(x.body), 4000) from public.sf_messages x
      where x.session_id = s.id and case when x.body like 'p1.%' then public.sf_json(x.body) ->> 'role' end = 'assistant'
      order by x.seq desc limit 1) end
  ) order by s.updated_at desc, s.id desc), '[]'::jsonb)
  from visible v join public.sf_sessions s on s.id = v.id left join public.sf_machines m on m.id = s.machine_id
$$;
revoke execute on function public.app_now(text,text) from public, anon;
grant execute on function public.app_now(text,text) to authenticated;

-- One session as its page shows it, in one read: the last n messages (or those before a seq), the
-- documents it wrote and whether its machine is online. Null when there is none the caller may see.
-- (app_steps, above, is what came between those messages.)
create or replace function public.app_session(session text, n integer default 20, before integer default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with s as materialized (
    select * from public.sf_sessions x where x.id = session and x.deleted_at is null
  ), found as materialized (
    select m.seq, m.body from public.sf_messages m
    where m.session_id = session and (before is null or m.seq < before)
    order by m.seq desc limit least(greatest(n, 1), 200) + 1
  ), page as (
    select f.seq, b.body ->> 'role' as role, b.body ->> 'text' as text, b.body ->> 'ts' as ts
    from (select * from found order by seq desc limit least(greatest(n, 1), 200)) f
      cross join lateral (select case when f.body like 'p1.%' then public.sf_json(f.body) end as body) b
  ), directory as materialized (
    select public.sf_directory() as names from s where s.team_id is not null or s.owner_id <> (select auth.uid())
  )
  select jsonb_build_object(
    'session', jsonb_build_object(
      'id', s.id, 'agent', s.agent, 'account', s.account, 'machine', coalesce(m.name, 'unknown'),
      'state', public.app_state(s.state, s.state_at, s.progress_at, s.progress), 'updated_at', s.updated_at,
      'title', meta.v ->> 'title', 'folder', meta.v ->> 'cwd', 'branch', meta.v ->> 'gitBranch',
      'team', (select names -> 'teams' from directory) ->> s.team_id::text, 'project', s.project,
      'owner', case when s.owner_id <> (select auth.uid()) then (select names -> 'people' from directory) ->> s.owner_id::text end,
      'attach', case when s.owner_id = (select auth.uid()) and s.agent in ('claude', 'codex') and m.platform <> 'web' then 'sf attach ' || s.id end,
      -- A copy of a Claude cloud session, which is answered there.
      'link', case when m.platform = 'web' and s.account = 'cloud' and s.native_id ~ '^cse_[A-Za-z0-9]+$' then 'https://claude.ai/code/session_' || substr(s.native_id, 5) end,
      -- Its plan is part of what was said: only with a message the caller could read.
      'progress', case when exists (select 1 from found) then public.app_progress(s.progress) end),
    'messages', coalesce((select jsonb_agg(jsonb_build_object('seq', p.seq, 'role', p.role, 'ts', p.ts, 'text', public.app_cut(p.text)) order by p.seq) from page p), '[]'),
    'steps', (select public.app_steps(session, min(p.seq) / 2, max(p.seq) / 2) from page p),
    'more', (select count(*) from found) > least(greatest(n, 1), 200),
    'files', coalesce((select jsonb_agg(to_jsonb(f) order by f.updated_at desc, f.path) from (
      select x.path, x.size_bytes, x.updated_at from public.sf_files x where x.session_id = session order by x.updated_at desc, x.path limit 30) f), '[]'),
    'online', m.last_seen > now() - interval '10 minutes',
    'seen_at', m.last_seen)
  from s left join public.sf_machines m on m.id = s.machine_id
    cross join lateral (select case when s.meta like 'p1.%' then public.sf_json(s.meta) end as v) meta
$$;
revoke execute on function public.app_session(text, integer, integer) from public, anon;
grant execute on function public.app_session(text, integer, integer) to authenticated;

-- Count every session but only send the marks shown on the 24-hour chart.
create or replace function public.app_machine_activity() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_object_agg(machine_id, jsonb_build_object('count', n, 'recent', recent)), '{}')
  from (
    select s.machine_id, count(*) as n, coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'agent', s.agent, 'title', public.sf_json(s.meta) ->> 'title',
      'updated_at', s.updated_at, 'state', public.app_state(s.state, s.state_at, s.progress_at, s.progress)
    ) order by s.updated_at desc) filter (where s.updated_at >= now() - interval '1 day'), '[]') as recent
    from public.sf_sessions s join public.sf_machines m on m.id = s.machine_id
    where s.owner_id = (select auth.uid()) and s.deleted_at is null and s.meta like 'p1.%'
      and m.revoked_at is null and m.platform <> 'web'
    group by s.machine_id
  ) activity
$$;
revoke execute on function public.app_machine_activity() from public, anon;
grant execute on function public.app_machine_activity() to authenticated;

-- The caller's coding sessions by project, the latest first: the Claude project that a copied thread is of, and
-- otherwise the folder by its name, which is what people call the repo, on whatever machine it is. Claude Code's
-- worktrees are in a folder of the repo's. With a key, that project alone, with its newest sessions.
create or replace function public.app_projects(only_key text default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with mine as materialized (
    select s.id, s.agent, s.machine_id, s.updated_at, s.progress, v.meta,
      public.app_state(s.state, s.state_at, s.progress_at, s.progress) as state,
      coalesce(v.meta #>> '{cloud,project}',
        substring(regexp_replace(v.meta ->> 'cwd', '[\\/]\.claude[\\/]worktrees[\\/].*$', '') from '([^\\/]+)[\\/]*$')) as key
    from public.sf_sessions s cross join lateral (select public.sf_json(s.meta) as meta offset 0) v
    where s.owner_id = (select auth.uid()) and s.deleted_at is null and s.agent in ('claude', 'codex') and s.meta like 'p1.%'
  ), projects as (
    select key, count(*) as sessions, count(*) filter (where state in ('waiting', 'error')) as waiting,
      count(*) filter (where state = 'running') as running, max(updated_at) as updated_at, bool_or(meta #> '{cloud,project}' is not null) as claude,
      -- A copy from after a summary may lack the name, which the project's other threads have.
      (array_agg(meta #>> '{cloud,projectName}' order by updated_at desc) filter (where meta #>> '{cloud,projectName}' is not null))[1] as name
    from mine where key is not null and (only_key is null or key = only_key)
    group by key order by max(updated_at) desc, key limit 200
  )
  select jsonb_build_object('projects', coalesce((select jsonb_agg(to_jsonb(p) order by p.updated_at desc, p.key) from projects p), '[]'))
    || case when only_key is null then '{}' else jsonb_build_object('sessions', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'agent', s.agent, 'machine', coalesce(m.name, 'unknown'), 'state', s.state, 'updated_at', s.updated_at,
        'title', s.meta ->> 'title', 'folder', s.meta ->> 'cwd', 'branch', s.meta ->> 'gitBranch', 'progress', public.app_progress(s.progress)
      ) order by s.updated_at desc, s.id desc)
      from (select * from mine where key = only_key order by updated_at desc, id desc limit 200) s
        left join public.sf_machines m on m.id = s.machine_id), '[]')) end
$$;
revoke execute on function public.app_projects(text) from public, anon;
grant execute on function public.app_projects(text) to authenticated;

-- Add a machine: a one-time code for sf login, made by the web app (lib/machine-code.ts there) for the
-- person signed in to it. Like one from sf trust machine (sf_pairings says how), but it brings no key.
-- One at a time: a new one ends the one before.
create or replace function public.app_pair_create(p_id text, p_auth_hash text) returns timestamptz
language plpgsql security definer set search_path = '' as $$
declare
  me uuid := (select auth.uid());
  until timestamptz := now() + interval '10 minutes';
begin
  perform public.sf_check_signin();
  -- Nor a token with a scope: its code would sign a machine in without one.
  if public.sf_token_scope() is not null then raise exception 'not signed in'; end if;
  if (p_id ~ '^[0-9a-f]{32}$' and p_auth_hash ~ '^[0-9a-f]{64}$') is not true then raise exception 'not a pairing code'; end if;
  delete from public.sf_pairings where expires_at < now() or (owner_id = me and machine_id is null);
  insert into public.sf_pairings (id, owner_id, auth_hash, session_id, expires_at)
    values (p_id, me, p_auth_hash, ((select auth.jwt()) ->> 'session_id')::uuid, until);
  return until;
end $$;
revoke execute on function public.app_pair_create(text, text) from public, anon;
grant execute on function public.app_pair_create(text, text) to authenticated;
