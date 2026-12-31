
-- Automatic vectors for sf search. Once a minute, while messages wait for a
-- vector, the database itself asks the sf-embed Edge Function to fill them in
-- (pg_cron starts it, pg_net sends the request), so no machine has to.
-- `sf setup --provider supabase --by-hand <folder>` adds this part with your project's URL in place of
-- the placeholder below. It needs sf-embed deployed with --no-verify-jwt
-- (docs/how-it-works.md): the database has no user token to send, so it proves
-- itself with a random secret that it keeps in the private schema sf_private,
-- which the API can't reach. The secret only lets sf-embed embed waiting
-- messages; it reads and returns nothing else.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create schema if not exists sf_private;
revoke all on schema sf_private from public, anon, authenticated;
create table if not exists sf_private.embed (
  single boolean primary key default true check (single),
  url text not null,
  secret text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')
);
-- No policies: even if the schema were ever exposed, the API reads nothing.
alter table sf_private.embed enable row level security;
revoke all on sf_private.embed from public, anon, authenticated;
insert into sf_private.embed (url) values ('{{project_url}}') on conflict (single) do update set url = excluded.url;

-- One request a minute for every 10 messages or parts that wait (about what sf-embed does
-- in one), 20 at most, each for its own share of them, so they never embed the same one
-- twice. A quiet project makes one, and someone's whole history doesn't hold everyone's up for days.
create or replace function sf_private.embed_tick() returns void
language plpgsql security definer set search_path = '' as $$
declare
  c sf_private.embed;
  waiting integer;
  shares integer;
begin
  select * into c from sf_private.embed;
  select count(*) into waiting from (
    (select 1 from public.sf_messages m where m.embedding is null and m.body like 'p1.%' limit 200)
    union all
    (select 1 from public.sf_chunks k where k.embedding is null limit 200)) w;
  shares := least(20, ceil(waiting / 10.0));
  for share in 0..shares - 1 loop
    perform net.http_post(
      url := c.url || '/functions/v1/sf-embed',
      headers := jsonb_build_object('content-type', 'application/json', 'x-sf-embed-secret', c.secret),
      body := jsonb_build_object('auto', share, 'of', shares),
      timeout_milliseconds := 60000);
  end loop;
end $$;
revoke execute on function sf_private.embed_tick() from public, anon, authenticated;

-- What sf-embed calls in this mode, with the service role and the secret:
-- waiting messages of every user, in one share, and their vectors back.
create or replace function public.sf_auto_unembedded(secret text, share integer, shares integer, n integer)
returns table (session_id text, seq integer, text text, part integer, revision text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (select 1 from sf_private.embed e where e.secret = sf_auto_unembedded.secret) then
    raise exception 'not allowed';
  end if;
  -- Which ones first, then their texts: one message can be many parts, and reading its body is the costly step.
  return query
    with picked as materialized (
      (select m.session_id, m.seq, 0 as part
       from public.sf_messages m
       where m.embedding is null and m.body like 'p1.%' and abs(hashtext(m.session_id || ':' || m.seq)::bigint) % greatest(shares, 1) = share
       limit least(n, 100))
      union all
      (select c.session_id, c.seq, c.part
       from public.sf_chunks c
       where c.embedding is null and abs(hashtext(c.session_id || ':' || c.seq || ':' || c.part)::bigint) % greatest(shares, 1) = share
       limit least(n, 100))
      limit least(n, 100)
    ), said as materialized (
      select m.session_id, m.seq, public.sf_text(m.body) as text, md5(m.body) as revision
      from (select distinct p.session_id, p.seq from picked p) x join public.sf_messages m on m.session_id = x.session_id and m.seq = x.seq
    )
    select p.session_id, p.seq, public.sf_part_text(s.text, p.part), p.part, s.revision
    from picked p join said s on s.session_id = p.session_id and s.seq = p.seq;
end $$;
create or replace function public.sf_auto_set_embeddings(secret text, items jsonb) returns integer
language plpgsql volatile security definer set search_path = '' as $$
begin
  if not exists (select 1 from sf_private.embed e where e.secret = sf_auto_set_embeddings.secret) then
    raise exception 'not allowed';
  end if;
  return public.sf_set_embeddings(items);
end $$;
revoke execute on function public.sf_auto_unembedded(text, integer, integer, integer) from public, anon, authenticated;
revoke execute on function public.sf_auto_set_embeddings(text, jsonb) from public, anon, authenticated;
grant execute on function public.sf_auto_unembedded(text, integer, integer, integer), public.sf_auto_set_embeddings(text, jsonb) to service_role;

-- A named cron.schedule updates that job in place (pg_cron 1.3+), so running
-- this again keeps one job, with the same id and run history.
select cron.schedule('sf-embed', '* * * * *', 'select sf_private.embed_tick()');
