import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { startPg, type Pg } from './pg.js';

/**
 * Teams in a real Postgres: providers/supabase/schema.sql loaded as the setup
 * loads it, then a team (Alice owns it, Ben is Admin, Carol
 * and Eve run groups, Dan is in a group under Carol's, Fay is a contractor),
 * every check made through the same functions and policies the API uses.
 * Skipped where Postgres or pgvector isn't installed, or as root.
 */

const started = startPg();
const pg = started.pg as Pg;
const skip = started.why ? `no Postgres here: ${started.why}` : false;

const people = ['alice', 'ben', 'carol', 'dan', 'eve', 'fay', 'solo', 'gus', 'hal'] as const;
type Who = (typeof people)[number];
const id = (p: Who) => `00000000-0000-0000-0000-0000000000${(people.indexOf(p) + 16).toString(16)}`;
const machine = (p: Who) => `00000000-0000-0000-0000-0000000001${(people.indexOf(p) + 16).toString(16)}`;
const email = (p: Who) => `${p}@example.test`;
const lit = (v: unknown): string => (v === null || v === undefined ? 'null' : Array.isArray(v) ? `array[${v.map(lit).join(',')}]::text[]` : typeof v === 'boolean' ? String(v) : `'${String(v).replace(/'/g, "''")}'`);

/** Calls an sf_permission_* function as a person, from their machine, and returns its JSON. */
function rpc(p: Who, fn: string, args: Record<string, unknown> = {}, jwt?: Record<string, unknown>) {
  const named = Object.entries({ ...args }).map(([k, v]) => `${k} => ${k === 'doc' ? `${lit(JSON.stringify(v))}::jsonb` : lit(v)}`);
  if (!['sf_permission_check', 'sf_permission_ls', 'sf_permission_log', 'sf_team_read', 'sf_team_command', 'sf_permission_unused'].includes(fn)) named.push(`machine => '${machine(p)}'`);
  const out = pg.as(id(p), `select to_jsonb(public.${fn}(${named.join(', ')}))::text;`, jwt);
  return out ? JSON.parse(out) : null;
}
function rpcError(p: Who, fn: string, args: Record<string, unknown> = {}) {
  try {
    rpc(p, fn, args);
  } catch (err) {
    return (err as Error).message;
  }
  assert.fail(`${fn} should have failed for ${p}`);
}
/** A session id no sign-in has any more: Supabase Auth deleted its row when it ended (sf trust rm, sf logout). */
const ENDED = '00000000-0000-0000-0000-0000000000ed';
/** What a person sees: ids from a query run as them. */
const sees = (p: Who, query: string) => pg.as(id(p), query).split('\n').filter(Boolean);
const check = (p: Who, action: string, resource: string) => rpc(p, 'sf_permission_check', { act: action, res: resource }).decision;

before(() => {
  if (skip) return;
  const rows = people.map((p) => `('${id(p)}', '${email(p)}')`).join(',');
  pg.sql(`
    insert into public.sf_allowed_emails values ${people.map((p) => `('${email(p)}')`).join(',')};
    insert into auth.users (id, email) values ${rows};
    insert into public.sf_machines (id, owner_id, name, platform, last_seen) values
      ${people.map((p) => `('${machine(p)}', '${id(p)}', '${p}-laptop', 'darwin', now())`).join(',')};
  `);
  const session = (sid: string, p: Who, cwd: string) =>
    `('${sid}', '${id(p)}', '${machine(p)}', 'claude', 'default', '${sid}', 'p1.${JSON.stringify({ title: `${sid} work`, cwd })}', now())`;
  pg.sql(`
    insert into public.sf_sessions (id, owner_id, machine_id, agent, account, native_id, meta, updated_at) values
      ${session('carol-pay', 'carol', '/Users/carol/code/payments-api')},
      ${session('dan-pay', 'dan', '/Users/dan/code/payments-api')},
      ${session('dan-side', 'dan', '/Users/dan/code/side-thing')},
      ${session('fay-web', 'fay', '/Users/fay/web/website')},
      ${session('solo-1', 'solo', '/Users/solo/code/payments-api')};
    insert into public.sf_messages (session_id, seq, owner_id, body) values
      ${['carol-pay', 'dan-pay', 'dan-side', 'fay-web', 'solo-1'].map((s) => `('${s}', 0, (select owner_id from public.sf_sessions where id = '${s}'), 'p1.${JSON.stringify({ role: 'user', text: `refund flow for ${s}` })}')`).join(',')};
    insert into public.sf_steps (session_id, seq, turn, owner_id, body) select session_id, 1, 0, owner_id, 'p1.[]' from public.sf_messages;
    insert into public.sf_files (id, session_id, owner_id, machine_id, path, name, size_bytes, updated_at)
      select 'f-' || id, id, owner_id, machine_id, 'docs/plan.md', 'h-' || id, 10, now() from public.sf_sessions;
  `);
});
after(() => pg?.stop());

test('the schema can be applied again', { skip }, () => {
  // startPg applied it once; a second time must change nothing and not fail.
  let sql = readFileSync(new URL('../../../providers/supabase/schema.sql', import.meta.url), 'utf8').replace('create extension if not exists pg_cron;', '');
  if (!pg.sql(`select 1 from pg_type where typname = 'halfvec'`)) sql = sql.replace(/halfvec_cosine_ops/g, 'vector_cosine_ops').replace(/halfvec/g, 'vector');
  pg.sql(sql);
});

test('a long message gets a part for each further 1,100 characters, and new text new ones', { skip }, () => {
  const parts = () => pg.sql(`select count(*) from public.sf_chunks where session_id = 'solo-1'`);
  const say = (n: number) => pg.as(id('solo'), `update public.sf_messages set body = 'p1.' || jsonb_build_object('role', 'user', 'text', 'refund ' || repeat('x', ${n}))::text where session_id = 'solo-1';`);
  assert.equal(parts(), '0');
  say(3000);
  assert.equal(parts(), '2');
  say(10);
  assert.equal(parts(), '0');
  // Only the database's own job may write vectors.
  assert.match(pg.tryAs(id('solo'), `select public.sf_set_embeddings('[]')`).error ?? '', /permission denied/);
});

test('a message sent again as it was is not written again, and new text is', { skip }, () => {
  const row = () => pg.sql(`select ctid, xmin from public.sf_messages where session_id = 'solo-1'`);
  const send = (body: string) =>
    pg.as(id('solo'), `insert into public.sf_messages (session_id, seq, body) values ('solo-1', 0, ${body}) on conflict (session_id, seq) do update set session_id = excluded.session_id, seq = excluded.seq, body = excluded.body;`);
  const before = row();
  send(`(select body from public.sf_messages where session_id = 'solo-1' and seq = 0)`);
  // A row lock may set xmax, but there is no new copy of the row.
  assert.equal(row(), before);
  // The automatic job still stores a vector on unchanged text.
  const vector = `('[' || array_to_string(array_fill(0.1::real, array[384]), ',') || ']')`;
  pg.sql(`update public.sf_messages set embedding = ${vector}::${pg.sql(`select format_type(atttypid, null) from pg_attribute where attrelid = 'public.sf_messages'::regclass and attname = 'embedding'`)} where session_id = 'solo-1'`);
  const stored = () => pg.sql(`select embedding is not null from public.sf_messages where session_id = 'solo-1'`);
  assert.equal(stored(), 't');
  send(`(select body from public.sf_messages where session_id = 'solo-1' and seq = 0)`);
  assert.equal(stored(), 't');
  send(`'p1.' || jsonb_build_object('role', 'user', 'text', 'refund again')::text`);
  assert.equal(stored(), 'f');
});

test('a read finds a person by index, however many others share the project', { skip }, () => {
  // With sequential scans priced out, a plan that still has one has no index it could use.
  const plan = (query: string) => pg.as(id('fay'), `set local enable_seqscan = off; explain ${query}`);
  for (const t of ['sf_sessions', 'sf_messages', 'sf_machines', 'sf_files']) {
    const [table] = plan(`select 1 from public.${t}`).split(/InitPlan|SubPlan/);
    assert.match(plan(`select 1 from public.${t}`), new RegExp(`Index Cond: \\(owner_id = ANY`), `${t}: ${table}`);
    assert.doesNotMatch(plan(`select 1 from public.${t}`), new RegExp(`Seq Scan on ${t}`), t);
  }
  // Every session in id order, a page at a time, as sf and sf-api read them (order=owner_id.asc,id.asc). By id
  // alone the cheapest plan walks the primary key through everyone's sessions for the few this person may read.
  const list = plan('select id from public.sf_sessions where deleted_at is null order by owner_id asc, id asc limit 1000');
  assert.match(list, /Index Cond: \(owner_id = ANY/, list);
  assert.doesNotMatch(list, /sf_sessions_pkey/, list);
});

test('one person on their own: only their own rows, as before', { skip }, () => {
  assert.deepEqual(sees('solo', 'select id from public.sf_sessions order by id'), ['solo-1']);
  assert.deepEqual(sees('solo', 'select session_id from public.sf_messages'), ['solo-1']);
  assert.deepEqual(sees('solo', 'select name from public.sf_machines'), ['solo-laptop']);
  assert.deepEqual(sees('dan', 'select id from public.sf_sessions order by id'), ['dan-pay', 'dan-side']);
  // No team: nothing placed, and nothing in the permission tables reachable.
  assert.equal(pg.sql(`select count(*) from public.sf_sessions where team_id is not null`), '0');
  assert.match(pg.tryAs(id('solo'), 'select * from public.sf_grants').error ?? '', /permission denied/);
  assert.deepEqual(rpc('solo', 'sf_permission_ls'), { teams: [], invites: [] });
  // Search runs as the caller too.
  assert.deepEqual(sees('solo', `select session_id from public.sf_hybrid_search('refund')`), ['solo-1']);
});

test('making a team, inviting and joining', { skip }, () => {
  assert.deepEqual(rpc('alice', 'sf_permission_team', { team_name: 'acme' }), { created: true, team: 'acme' });
  // Someone outside it learns that the name is taken, and nothing of what the team has in it.
  for (const base of [undefined, 'Member', 'no-such-role']) {
    assert.match(rpcError('ben', 'sf_permission_team', { team_name: 'acme', ...(base && { base }) }), /the name acme is taken; choose another/, base);
  }
  for (const p of ['ben', 'carol', 'dan', 'eve', 'fay'] as Who[]) assert.equal(rpc('alice', 'sf_permission_member', { team_name: 'acme', who: email(p) }).invited, email(p));
  // An invite alone gives nothing, and only the invited address can accept it.
  assert.deepEqual(rpc('dan', 'sf_permission_ls').invites.map((i: any) => i.team), ['acme']);
  assert.match(rpcError('dan', 'sf_permission_ls', { team_name: 'acme' }), /no team acme/);
  assert.match(rpcError('solo', 'sf_permission_member', { team_name: 'acme', who: 'me' }), /no invite/);
  for (const p of ['ben', 'carol', 'dan', 'eve', 'fay'] as Who[]) assert.equal(rpc(p, 'sf_permission_member', { team_name: 'acme', who: 'me' }).joined, true);
  assert.deepEqual(rpc('dan', 'sf_permission_ls').teams.map((t: any) => [t.team, t.roles]), [['acme', ['base']]]);
  // Joining alone shares nothing: no project matches yet.
  assert.deepEqual(sees('ben', 'select id from public.sf_sessions'), []);
});

test('projects decide which sessions are the team\'s', { skip }, () => {
  assert.equal(rpc('alice', 'sf_permission_project', { team_name: 'acme', project_name: 'payments', repos: ['payments*'] }).sessions, 2);
  rpc('alice', 'sf_permission_project', { team_name: 'acme', project_name: 'website', repos: ['website'] });
  assert.deepEqual(pg.sql(`select id || ':' || coalesce(project, '-') from public.sf_sessions order by id`).split('\n'), [
    'carol-pay:payments', 'dan-pay:payments', 'dan-side:-', 'fay-web:website', 'solo-1:-', // solo is in no team, whatever the folder
  ]);
  // A Member can't make projects.
  assert.match(rpc('dan', 'sf_permission_project', { team_name: 'acme', project_name: 'x', repos: ['x'] }).error, /Not allowed: sf:ManagePolicies/);
  // The owner can't move a session into a team or project the rules don't put it in.
  pg.as(id('dan'), `update public.sf_sessions set project = 'website' where id = 'dan-pay';`);
  pg.as(id('dan'), `update public.sf_sessions set team_id = (select team_id from public.sf_sessions where id = 'dan-pay'), project = 'payments' where id = 'dan-side';`);
  assert.equal(pg.sql(`select string_agg(id || ':' || coalesce(project, '-'), ' ' order by id) from public.sf_sessions where owner_id = '${id('dan')}'`), 'dan-pay:payments dan-side:-');
  // A new session is placed when it is first uploaded.
  pg.as(id('dan'), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('dan-pay2', '${machine('dan')}', 'codex', 'w', 'n', 'p1.{"cwd":"/x/payments-web"}', now());`);
  assert.equal(pg.sql(`select project from public.sf_sessions where id = 'dan-pay2'`), 'payments');
});

test('the base role: every member sees team sessions, never personal ones', { skip }, () => {
  assert.deepEqual(sees('fay', 'select id from public.sf_sessions order by id'), ['carol-pay', 'dan-pay', 'dan-pay2', 'fay-web']);
  assert.deepEqual(sees('fay', 'select session_id from public.sf_messages order by 1'), ['carol-pay', 'dan-pay', 'fay-web']);
  assert.deepEqual(sees('fay', `select session_id from public.sf_hybrid_search('refund') order by 1`), ['carol-pay', 'dan-pay', 'fay-web']);
  assert.deepEqual(sees('fay', `select distinct session_id from public.sf_search_hits(websearch_to_tsquery('english', 'refund')) order by 1`), ['carol-pay', 'dan-pay', 'fay-web']);
  const dashboard = JSON.parse(pg.as(id('fay'), "select public.app_now('acme','payments')"));
  assert.deepEqual(dashboard.map((s: any) => s.id).sort(), ['carol-pay', 'dan-pay', 'dan-pay2']);
  assert.equal(dashboard.find((s: any) => s.id === 'carol-pay').owner, email('carol'));
  assert.equal(pg.as(id('solo'), "select public.app_now('acme')"), '[]');
  // A session's page shows a teammate's words, and no way to attach nor its files; to someone else there is no such session.
  const page = (p: Who, s: string) => JSON.parse(pg.as(id(p), `select public.app_session('${s}')`) || 'null');
  const theirs = page('fay', 'dan-pay');
  assert.deepEqual([theirs.session.owner, theirs.session.team, theirs.session.project, theirs.session.attach, theirs.files], [email('dan'), 'acme', 'payments', null, []]);
  assert.match(theirs.messages[0].text, /refund/);
  assert.deepEqual([page('solo', 'dan-pay'), page('fay', 'dan-side')], [null, null]);
  // One damaged progress shows nothing, and the rest of the page stays.
  for (const [bad, shown] of [['p1.{"plan', null], ['p1.{"plan": {}}', null], ['p1.{"last": "building"}', { last: 'building' }]] as const) {
    pg.sql(`update public.sf_sessions set progress = '${bad}' where id = 'dan-pay'`);
    assert.deepEqual(JSON.parse(pg.as(id('fay'), "select public.app_now('acme','payments')")).find((s: any) => s.id === 'dan-pay').progress, shown);
  }
  pg.sql(`update public.sf_sessions set progress = null where id = 'dan-pay'`);
  assert.doesNotMatch(pg.as(id('fay'), 'select public.app_machine_activity()'), /dan-pay/);
  // Steps hold what commands printed: only the owner's own, whatever the role (transcripts go through sf-api, logged).
  assert.deepEqual(sees('fay', 'select session_id from public.sf_steps'), ['fay-web']);
  // Viewer has no files: only the owner's own.
  assert.deepEqual(sees('fay', 'select session_id from public.sf_files'), ['fay-web']);
  assert.deepEqual(sees('fay', 'select name from public.sf_machines order by name'), ['carol-laptop', 'dan-laptop', 'fay-laptop']);
  // Reads only: someone else's team session can't be changed.
  pg.as(id('fay'), `update public.sf_sessions set state = 'x' where id = 'dan-pay'; delete from public.sf_messages where session_id = 'dan-pay';`);
  assert.equal(pg.sql(`select coalesce(state, '-') || (select count(*) from public.sf_messages where session_id = 'dan-pay') from public.sf_sessions where id = 'dan-pay'`), '-1');
  // Contractors shouldn't see everything: base role none, and Viewer for staff instead.
  rpc('alice', 'sf_permission_team', { team_name: 'acme', base: 'none' });
  assert.deepEqual(sees('fay', 'select id from public.sf_sessions order by id'), ['fay-web']);
  assert.equal(page('fay', 'dan-pay'), null);
});

test('groups and grants, as in the design\'s example', { skip }, () => {
  const grant = (by: Who, who: string, role: string, on: string) => rpc(by, 'sf_permission_grant', { team_name: 'acme', who, role_name: role, on_scope: on });
  assert.equal(grant('alice', email('ben'), 'Admin', 'team').granted, 'Admin');
  rpc('ben', 'sf_permission_group', { team_name: 'acme', group_name: 'staff', add_members: [email('alice'), email('carol'), email('dan'), email('eve')] });
  assert.equal(grant('ben', 'group:staff', 'Viewer', 'team').granted, 'Viewer');
  for (const g of ['backend', 'frontend', 'contractors']) rpc('ben', 'sf_permission_group', { team_name: 'acme', group_name: g });
  rpc('ben', 'sf_permission_group', { team_name: 'acme', group_name: 'contractors', add_members: [email('fay')] });
  grant('ben', email('carol'), 'GroupAdmin', 'group:backend');
  grant('ben', email('eve'), 'GroupAdmin', 'group:frontend');
  rpc('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'lead', Description: 'Runs a project', Extends: ['Member'], Actions: ['sf:SendMessage', 'sf:Approve', 'sf:StopSession'] } });
  grant('ben', email('carol'), 'lead', 'project:payments');
  grant('ben', email('eve'), 'lead', 'project:website');

  // Carol runs backend: a subgroup under it, its members, and grants up to what she holds.
  rpc('carol', 'sf_permission_group', { team_name: 'acme', group_name: 'payments-team', parent: 'backend', add_members: [email('dan')] });
  assert.equal(grant('carol', 'group:payments-team', 'Member', 'project:payments').granted, 'Member');
  // Contractors is nobody's group but the admins': Eve can't grant to it, Ben can.
  assert.match(grant('eve', 'group:contractors', 'Member', 'project:website').error, /don't manage/);
  assert.equal(grant('ben', 'group:contractors', 'Member', 'project:website').granted, 'Member');
});

test('what groups can\'t do to each other, or to themselves', { skip }, () => {
  const grant = (by: Who, who: string, role: string, on: string) => rpc(by, 'sf_permission_grant', { team_name: 'acme', who, role_name: role, on_scope: on });
  // Eve runs frontend, not backend or its subgroups.
  assert.match(grant('eve', 'group:payments-team', 'Viewer', 'project:website').error, /don't manage group:payments-team/);
  assert.match(rpc('eve', 'sf_permission_group', { team_name: 'acme', group_name: 'payments-team', add_members: [email('fay')] }).error, /ManageMembers on sfn:acme:group\/payments-team/);
  assert.match(rpc('eve', 'sf_permission_group', { team_name: 'acme', group_name: 'eve-sub', parent: 'backend' }).error, /ManageMembers/);
  // Five deep at most, those that move along with a group included.
  const put = (group_name: string, parent?: string) => ({ team_name: 'acme', group_name, ...(parent && { parent }) });
  for (const [g, p] of [['d1'], ['d2', 'd1'], ['d3', 'd2'], ['e1'], ['e2', 'e1'], ['e3', 'e2']]) rpc('ben', 'sf_permission_group', put(g, p));
  assert.match(rpcError('ben', 'sf_permission_group', put('e1', 'd3')), /5 deep/);
  rpc('ben', 'sf_permission_group', put('e1', 'd2'));
  assert.match(rpcError('ben', 'sf_permission_group', put('e4', 'e3')), /5 deep/);
  for (const g of ['e3', 'e2', 'e1', 'd3', 'd2', 'd1']) rpc('ben', 'sf_permission_group_rm', { team_name: 'acme', group_name: g });
  // Nobody changes their own access, and nobody grants more than they hold.
  assert.match(grant('carol', email('carol'), 'Admin', 'team').error, /don't manage|own access/);
  assert.match(grant('carol', email('dan'), 'Admin', 'team').error, /actions you don't hold/);
  assert.match(grant('carol', email('dan'), 'lead', 'project:website').error, /actions you don't hold/);
  assert.match(grant('ben', email('ben'), 'Owner', 'team').error, /own access/);
  assert.match(grant('ben', email('carol'), 'Owner', 'team').error, /actions you don't hold/);
  assert.match(rpc('carol', 'sf_permission_group', { team_name: 'acme', group_name: 'backend', add_members: [email('carol')] }).error, /not your own groups/);
  // A role can't hold more than its writer has.
  assert.match(rpcError('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'payer', Actions: ['sf:ManageBilling'] } }), /actions you don't have/);
  // Group admins don't manage roles, projects or the team.
  assert.match(rpc('carol', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'x', Actions: ['sf:ReadSession'] } }).error, /ManagePolicies/);
  assert.match(rpc('carol', 'sf_permission_member', { team_name: 'acme', who: 'new@example.test' }).error, /ManageMembers on sfn:acme:team/);
  // Only an Owner removes an Owner; the last Owner can't leave.
  assert.match(rpc('ben', 'sf_permission_member_rm', { team_name: 'acme', who: email('alice') }).error, /only an Owner/);
  assert.match(rpcError('alice', 'sf_permission_member_rm', { team_name: 'acme', who: 'me' }), /last Owner/);
  assert.match(rpc('alice', 'sf_permission_grant', { team_name: 'acme', who: email('alice'), role_name: 'Owner', on_scope: 'team', undo: true }).error, /own access/);
});

test('who manages less than a group does can\'t decide who is in it, and the last Owner stays', { skip }, () => {
  const t = { team_name: 'club' };
  const group = (by: Who, group_name: string, more: Record<string, unknown> = {}) => rpc(by, 'sf_permission_group', { ...t, group_name, ...more });
  const grant = (by: Who, who: string, role_name: string, on_scope = 'team', undo = false) => rpc(by, 'sf_permission_grant', { ...t, who, role_name, on_scope, undo });
  const roles = (p: Who) => pg.sql(`select coalesce(string_agg(distinct sid, ' ' order by sid), '') from public.sf_grants g join public.sf_teams t on t.id = g.team_id where t.name = 'club' and user_id = '${id(p)}'`);
  rpc('alice', 'sf_permission_team', { ...t, base: 'none' });
  for (const p of ['ben', 'carol', 'dan'] as Who[]) {
    rpc('alice', 'sf_permission_member', { ...t, who: email(p) });
    rpc(p, 'sf_permission_member', { ...t, who: 'me' });
  }
  grant('alice', email('ben'), 'Admin');
  group('alice', 'owners', { add_members: [email('carol')] });
  grant('alice', 'group:owners', 'Owner');
  const inOwners = roles('carol');

  // Ben, an Admin, can't step into the Owners' group, put Carol out of it, go in under it, or remove it.
  const no = /granted more than you hold/;
  assert.match(group('ben', 'owners', { add_members: [email('ben')] }).error, /not your own groups/);
  assert.match(group('ben', 'owners', { add_members: [email('dan')] }).error, no);
  assert.equal(pg.sql(`select decision || ' ' || (detail ->> 'why') from public.sf_audit order by id desc limit 1`), 'DENY escalation');
  assert.match(group('ben', 'owners', { remove_members: [email('carol')] }).error, no);
  assert.match(group('ben', 'helpers', { parent: 'owners' }).error, no);
  // Nor move a group he is in, wherever to.
  group('alice', 'mine', { add_members: [email('ben')] });
  assert.match(group('ben', 'mine', { parent: 'owners' }).error, /not your own groups/);
  assert.match(group('ben', 'owners', { parent: 'mine' }).error, no);
  assert.match(rpc('ben', 'sf_permission_group_rm', { ...t, group_name: 'owners' }).error, no);
  assert.equal(roles('ben'), 'Admin');
  assert.equal(roles('carol'), inOwners);

  // Dan runs one group: he adds people to it while he holds what it gives, and no longer once it manages the whole team.
  group('ben', 'desk');
  grant('ben', email('dan'), 'GroupAdmin', 'group:desk');
  grant('ben', 'group:desk', 'Viewer');
  assert.match(group('dan', 'desk', { add_members: [email('carol')] }).error, no);
  grant('ben', email('dan'), 'Viewer');
  assert.equal(group('dan', 'desk', { add_members: [email('carol')] }).group, 'desk');
  assert.equal(group('dan', 'desk', { remove_members: [email('carol')] }).group, 'desk');
  // Refused as a whole: nobody is added beside the one who may not be.
  assert.match(group('dan', 'desk', { add_members: [email('carol'), email('dan')] }).error, /not your own groups/);
  assert.equal(pg.sql(`select count(*) from public.sf_group_members where group_name = 'desk'`), '0');
  grant('ben', 'group:desk', 'Admin');
  assert.match(group('dan', 'desk', { add_members: [email('carol')] }).error, no);

  // Once the group holds the only Owner, it can't be emptied or removed, not even by that Owner, or by one for a while.
  grant('carol', email('alice'), 'Owner', 'team', true);
  assert.match(group('carol', 'owners', { remove_members: [email('carol')] }).error, /not your own groups/);
  assert.match(rpc('carol', 'sf_permission_group_rm', { ...t, group_name: 'owners' }).error, /not your own groups/);
  rpc('carol', 'sf_permission_grant', { ...t, who: email('alice'), role_name: 'Owner', on_scope: 'team', until: new Date(Date.now() + 3600_000).toISOString() });
  assert.match(group('alice', 'owners', { remove_members: [email('carol')] }).error, no);
  assert.match(rpc('alice', 'sf_permission_group_rm', { ...t, group_name: 'owners' }).error, no);
  assert.equal(roles('carol'), inOwners);
  rpc('carol', 'sf_permission_team_rm', t);
});

test('reads follow the grants', { skip }, () => {
  // Dan (payments-team, Member on payments): payments sessions, their files; not website.
  assert.deepEqual(sees('dan', 'select id from public.sf_sessions order by id'), ['carol-pay', 'dan-pay', 'dan-pay2', 'dan-side', 'fay-web']);
  assert.deepEqual(sees('dan', `select session_id from public.sf_files order by 1`), ['carol-pay', 'dan-pay', 'dan-side']);
  // Fay (contractors, Member on website): only website.
  assert.deepEqual(sees('fay', 'select id from public.sf_sessions order by id'), ['fay-web']);
  assert.equal(check('fay', 'sf:ReadSession', 'sfn:acme:session/dan-pay'), 'NOT_FOUND');
  assert.equal(check('dan', 'sf:ReadTranscript', 'sfn:acme:session/carol-pay'), 'ALLOW');
  assert.equal(check('dan', 'sf:ReadTranscript', 'sfn:acme:session/fay-web'), 'DENY'); // he sees it (staff Viewer), can't read its transcript
  assert.equal(check('dan', 'sf:ReadSession', 'sfn:acme:session/dan-side'), 'ALLOW'); // Self: his own
  assert.equal(check('solo', 'sf:ListSessions', 'sfn:acme:team'), 'NOT_FOUND');
  assert.equal(check('carol', 'sf:SendMessage', 'sfn:acme:session/dan-pay'), 'ALLOW');
  assert.equal(check('dan', 'sf:SendMessage', 'sfn:acme:session/carol-pay'), 'DENY');
  // Transcripts and files of others go through sf_team_read (sf-api), which logs each.
  assert.equal(rpc('dan', 'sf_team_read', { session: 'carol-pay', act: 'sf:ReadTranscript' }), id('carol'));
  assert.equal(rpc('fay', 'sf_team_read', { session: 'carol-pay', act: 'sf:ReadTranscript' }), null);
  // check --as needs ReadPermissions.
  assert.equal(rpc('ben', 'sf_permission_check', { act: 'sf:ReadFiles', res: 'sfn:acme:session/carol-pay', as_email: email('fay') }).decision, 'NOT_FOUND');
  assert.match(rpc('dan', 'sf_permission_check', { act: 'sf:ReadFiles', res: 'sfn:acme:team', as_email: email('fay') }).error, /ReadPermissions/);
});

test('every built-in role allows exactly its actions', { skip }, () => {
  rpc('alice', 'sf_permission_member', { team_name: 'acme', who: email('gus') });
  rpc('gus', 'sf_permission_member', { team_name: 'acme', who: 'me' });
  const all: string[] = JSON.parse(pg.sql(`select to_json(public.sf_actions())`));
  const roles = JSON.parse(pg.sql(`select json_object_agg(name, actions) from public.sf_builtin_roles()`));
  const expected: Record<string, string[]> = {
    Owner: all,
    Admin: all.filter((a) => a !== 'sf:ManageBilling'),
    GroupAdmin: ['sf:ManageMembers', 'sf:ReadPermissions'],
    Billing: ['sf:ManageBilling', 'sf:ReadPermissions'],
    Member: ['sf:ListSessions', 'sf:ReadSession', 'sf:ListMachines', 'sf:ReadTranscript', 'sf:ReadFiles', 'sf:ReadSkill'],
    Viewer: ['sf:ListSessions', 'sf:ReadSession', 'sf:ListMachines'],
  };
  assert.deepEqual(Object.keys(roles).sort(), Object.keys(expected).sort());
  for (const [role, actions] of Object.entries(expected)) {
    const on = role === 'GroupAdmin' ? 'group:frontend' : 'team';
    const res = role === 'GroupAdmin' ? 'sfn:acme:group/frontend' : 'sfn:acme:team';
    assert.ok(rpc('alice', 'sf_permission_grant', { team_name: 'acme', who: email('gus'), role_name: role, on_scope: on }).granted);
    const got = JSON.parse(pg.sql(`select coalesce(json_agg(a order by a), '[]') from unnest(public.sf_actions()) a where public.sf_authorize_for('${id('gus')}', a, '${res}') ->> 'decision' = 'ALLOW'`));
    assert.deepEqual(got, [...actions].sort(), role);
    assert.ok(rpc('alice', 'sf_permission_grant', { team_name: 'acme', who: email('gus'), role_name: role, on_scope: on, undo: true }).revoked);
  }
  // With no grants, nothing (base role is none now).
  assert.equal(pg.sql(`select count(*) from public.sf_grants where user_id = '${id('gus')}'`), '0');
});

test('roles are checked before they are saved', { skip }, () => {
  const role = (doc: unknown) => rpcError('ben', 'sf_permission_role', { team_name: 'acme', doc });
  assert.match(role({ Role: 'x', Actions: ['sf:ReadEverything'] }), /no action matches sf:ReadEverything/);
  assert.match(role({ Role: 'x', Actions: ['sf:Read*'], Effect: 'Allow' }), /unknown field Effect/);
  assert.match(role({ Role: 'Lead', Actions: ['sf:ReadSession'] }), /lowercase/);
  assert.match(role({ Role: 'x', Extends: ['Owner'] }), /no role extends Owner/);
  assert.match(role({ Role: 'x', Extends: ['nope'] }), /no role nope/);
  rpc('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'r1', Actions: ['sf:Read*'] } });
  rpc('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'r2', Extends: ['r1'] } });
  assert.match(role({ Role: 'r1', Extends: ['r2'] }), /extend itself/);
  // Globs expand against the list of actions.
  assert.deepEqual(rpc('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'r2', Extends: ['r1'], Actions: ['sf:ListSessions'] } }).actions, [
    'sf:ListSessions', 'sf:ReadAudit', 'sf:ReadFiles', 'sf:ReadPermissions', 'sf:ReadSession', 'sf:ReadSkill', 'sf:ReadTranscript',
  ]);
  assert.match(rpcError('ben', 'sf_permission_role_rm', { team_name: 'acme', role_name: 'r1' }), /r2 extends it/);
  assert.match(rpcError('ben', 'sf_permission_role_rm', { team_name: 'acme', role_name: 'lead' }), /still granted/);
});

test('a revoked machine changes nothing; MFA when the team asks for it', { skip }, () => {
  pg.sql(`update public.sf_machines set revoked_at = now() where id = '${machine('gus')}'`);
  assert.match(rpcError('gus', 'sf_permission_member_rm', { team_name: 'acme', who: 'me' }), /revoked/);
  // Nor does a sign-in that was ended, though it names a machine that isn't revoked: these functions run without the policies.
  assert.throws(() => rpc('alice', 'sf_permission_member', { team_name: 'acme', who: 'x@example.test' }, { session_id: ENDED }), /this sign-in was ended/);
  assert.throws(() => rpc('ben', 'sf_team_command', { id: ENDED, target: machine('carol'), sender: machine('ben'), kind: 'send', body: 'x1.a', sig: 's', session: 'carol-pay' }, { session_id: ENDED }), /this sign-in was ended/);
  // Not from a sign-in without one: it would lock out whoever turned it on.
  assert.match(rpcError('alice', 'sf_permission_team', { team_name: 'acme', mfa: true }), /second factor first/);
  assert.match(rpcError('alice', 'sf_permission_team', { team_name: 'locked', mfa: true }), /second factor first/);
  rpc('alice', 'sf_permission_team', { team_name: 'acme', mfa: true }, { aal: 'aal2' });
  assert.match(rpc('ben', 'sf_permission_member', { team_name: 'acme', who: 'x@example.test' }).error, /ManageMembers/);
  assert.equal(rpc('ben', 'sf_permission_member', { team_name: 'acme', who: 'x@example.test' }, { aal: 'aal2' }).invited, 'x@example.test');
  // Nor does anyone hand out roles without it.
  const grant = { team_name: 'acme', who: email('eve'), role_name: 'Viewer', on_scope: 'team' };
  assert.match(rpc('alice', 'sf_permission_grant', grant).error, /RequireMFA/);
  assert.ok(rpc('alice', 'sf_permission_grant', grant, { aal: 'aal2' }).granted);
  assert.ok(rpc('alice', 'sf_permission_grant', { ...grant, undo: true }, { aal: 'aal2' }).revoked);
  // Reading needs no second factor.
  assert.equal(check('ben', 'sf:ReadSession', 'sfn:acme:session/dan-pay'), 'ALLOW');
  rpc('alice', 'sf_permission_team', { team_name: 'acme', mfa: false }, { aal: 'aal2' });
});

test('who may only manage policies can\'t raise what every member may do', { skip }, () => {
  rpc('alice', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'rules-only', Actions: ['sf:ManagePolicies'] } });
  const grant = { team_name: 'acme', who: email('fay'), role_name: 'rules-only', on_scope: 'team' };
  rpc('alice', 'sf_permission_grant', grant);
  assert.match(rpc('fay', 'sf_permission_team', { team_name: 'acme', base: 'Member' }).error, /don't hold/);
  assert.equal(pg.sql(`select decision || ' ' || (detail ->> 'why') from public.sf_audit order by id desc limit 1`), 'DENY escalation');
  rpc('alice', 'sf_permission_grant', { ...grant, undo: true });
  rpc('alice', 'sf_permission_role_rm', { team_name: 'acme', role_name: 'rules-only' });
});

test('an invite that is cancelled lets nobody sign up, and an address let in by hand stays', { skip }, () => {
  const allowed = (e: string) => pg.sql(`select count(*) from public.sf_allowed_emails where email = '${e}'`);
  pg.sql(`insert into public.sf_allowed_emails (email) values ('kept@example.test')`);
  for (const [who, left] of [['wrong@example.test', '0'], ['kept@example.test', '1']]) {
    rpc('alice', 'sf_permission_member', { team_name: 'acme', who });
    assert.equal(allowed(who), '1');
    rpc('alice', 'sf_permission_member_rm', { team_name: 'acme', who });
    assert.equal(allowed(who), left, who);
  }
});

test('statements: conditions on session metadata, resources, and Deny', { skip }, () => {
  const grant = (by: Who, who: string, role: string, on: string, extra: Record<string, unknown> = {}) =>
    rpc(by, 'sf_permission_grant', { team_name: 'acme', who, role_name: role, on_scope: on, ...extra });
  // Fay may see the team's Claude sessions, and read transcripts in payments only.
  rpc('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'reviewer', Statement: [
    { Effect: 'Allow', Action: ['sf:ListSessions', 'sf:ReadSession'], Condition: { StringEquals: { 'sf:Agent': 'claude' } } },
    { Effect: 'Allow', Action: 'sf:ReadTranscript', Resource: 'sfn:acme:project/payments' },
  ] } });
  grant('ben', email('fay'), 'reviewer', 'team');
  assert.deepEqual(sees('fay', 'select id from public.sf_sessions order by id'), ['carol-pay', 'dan-pay', 'fay-web']); // not dan-pay2 (Codex)
  assert.deepEqual(sees('fay', 'select session_id from public.sf_messages order by 1'), ['carol-pay', 'dan-pay', 'fay-web']);
  assert.equal(check('fay', 'sf:ReadTranscript', 'sfn:acme:session/carol-pay'), 'ALLOW');
  assert.deepEqual(sees('fay', 'select session_id from public.sf_steps'), ['fay-web']);
  assert.equal(check('fay', 'sf:ReadSession', 'sfn:acme:session/dan-pay2'), 'NOT_FOUND');
  assert.equal(rpc('fay', 'sf_permission_check', { act: 'sf:ReadTranscript', res: 'sfn:acme:session/carol-pay' }).sid, 'reviewer');
  // An explicit Deny wins over every Allow, here over Dan's Member.
  assert.equal(check('dan', 'sf:ReadTranscript', 'sfn:acme:session/carol-pay'), 'ALLOW');
  rpc('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'no-carol', Statement: [
    { Effect: 'Deny', Action: ['sf:ReadSession', 'sf:ReadTranscript', 'sf:ReadFiles'], Condition: { StringEquals: { 'sf:Owner': email('carol') } } },
  ] } });
  grant('ben', email('dan'), 'no-carol', 'project:payments');
  assert.equal(check('dan', 'sf:ReadTranscript', 'sfn:acme:session/carol-pay'), 'DENY');
  assert.deepEqual(sees('dan', `select session_id from public.sf_messages where session_id like 'carol%'`), []);
  assert.deepEqual(sees('dan', `select id from public.sf_sessions where id like 'carol%'`), ['carol-pay']); // listing isn't denied
  grant('ben', email('dan'), 'no-carol', 'project:payments', { undo: true });
  // The operators, as IAM has them.
  const cond = (c: unknown, ctx: unknown) => pg.sql(`select public.sf_cond('${JSON.stringify(c)}'::jsonb, '${JSON.stringify(ctx)}'::jsonb)`);
  assert.equal(cond({ IpAddress: { 'sf:SourceIp': '10.0.0.0/8' } }, { 'sf:SourceIp': '10.1.2.3' }), 't');
  assert.equal(cond({ IpAddress: { 'sf:SourceIp': '10.0.0.0/8' } }, {}), 'f');
  assert.equal(cond({ NotIpAddress: { 'sf:SourceIp': '10.0.0.0/8' } }, {}), 't');
  // What isn't an address is none of the trusted ones: a caller who sends one doesn't step around the rule.
  assert.equal(cond({ IpAddress: { 'sf:SourceIp': '10.0.0.0/8' } }, { 'sf:SourceIp': 'unknown' }), 'f');
  assert.equal(cond({ NotIpAddress: { 'sf:SourceIp': '10.0.0.0/8' }, StringEquals: { 'sf:Agent': 'claude' } }, { 'sf:SourceIp': 'unknown', 'sf:Agent': 'claude' }), 't');
  assert.equal(cond({ NotIpAddress: { 'sf:SourceIp': '10.0.0.0/8' }, StringEquals: { 'sf:Agent': 'claude' } }, { 'sf:SourceIp': 'unknown', 'sf:Agent': 'codex' }), 'f');
  assert.equal(cond({ DateLessThan: { 'sf:CurrentTime': '2030-01-01T00:00:00Z' } }, { 'sf:CurrentTime': '2026-12-21T10:00:00Z' }), 't');
  assert.equal(cond({ StringEquals: { 'sf:Owner': '${sf:Principal}' } }, { 'sf:Owner': 'a@x.test', 'sf:Principal': 'a@x.test' }), 't');
  assert.equal(cond({ StringLike: { 'sf:Resource': 'sfn:acme:project/pay*' } }, { 'sf:Resource': ['sfn:acme:session/s', 'sfn:acme:project/payments'] }), 't');
  assert.equal(cond({ StringEquals: { 'sf:Agent': ['codex', 'claude'] }, Bool: { 'sf:MultiFactorAuth': 'true' } }, { 'sf:Agent': 'claude', 'sf:MultiFactorAuth': 'false' }), 'f');
  // The lint names what is wrong before anything is saved.
  const bad = (st: unknown) => rpcError('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'bad', Statement: [st] } });
  assert.match(bad({ Effect: 'Maybe', Action: 'sf:ReadSession' }), /Effect is Allow or Deny/);
  assert.match(bad({ Effect: 'Allow', Action: 'sf:ReadSession', Condition: { StringSorta: { 'sf:Agent': 'x' } } }), /unknown condition operator StringSorta/);
  assert.match(bad({ Effect: 'Allow', Action: 'sf:ReadSession', Condition: { StringEquals: { 'sf:Color': 'x' } } }), /unknown condition key sf:Color/);
  assert.match(bad({ Effect: 'Allow', Action: 'sf:ReadSession', Condition: { DateLessThan: { 'sf:CurrentTime': 'soon' } } }), /not a date or an address/);
  assert.match(bad({ Effect: 'Allow', Action: 'sf:ReadSession', Resource: 'arn:aws:s3:::x' }), /Resource arn:aws:s3:::x/);
  assert.match(bad({ Effect: 'Allow', Action: 'sf:ReadSession', Principal: '*' }), /unknown field Principal/);
  // Conditional Allows still count against escalation: Carol can't write a role with what she lacks, conditions or not.
  assert.match(rpc('carol', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'x', Statement: [{ Effect: 'Allow', Action: 'sf:ReadAudit' }] } }).error, /ManagePolicies/);
  assert.match(rpcError('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'x', Statement: [{ Effect: 'Allow', Action: 'sf:ManageBilling', Condition: { Bool: { 'sf:MultiFactorAuth': 'true' } } }] } }), /actions you don't have/);
});

test('guardrails deny for everyone in the team, and can\'t lock it out', { skip }, () => {
  const policy = (doc: unknown) => rpc('alice', 'sf_permission_policy', { team_name: 'acme', doc });
  assert.deepEqual(policy({ Policy: 'payments-private', Description: 'No transcripts of payments', Statement: [
    { Effect: 'Deny', Action: 'sf:ReadTranscript', Condition: { StringEquals: { 'sf:Project': 'payments' } } },
  ] }).denies, ['sf:ReadTranscript']);
  assert.equal(check('ben', 'sf:ReadTranscript', 'sfn:acme:session/carol-pay'), 'DENY'); // Admin too
  assert.equal(rpc('ben', 'sf_permission_check', { act: 'sf:ReadTranscript', res: 'sfn:acme:session/carol-pay' }).sid, 'guardrail:payments-private');
  assert.equal(rpc('ben', 'sf_team_read', { session: 'carol-pay', act: 'sf:ReadTranscript' }), null);
  assert.equal(check('carol', 'sf:ReadTranscript', 'sfn:acme:session/carol-pay'), 'ALLOW'); // her own: Self
  assert.equal(check('ben', 'sf:ReadTranscript', 'sfn:acme:session/fay-web'), 'ALLOW'); // other projects
  assert.match(rpcError('alice', 'sf_permission_policy', { team_name: 'acme', doc: { Policy: 'p', Statement: [{ Effect: 'Allow', Action: 'sf:ReadSession' }] } }), /only denies/);
  assert.match(rpcError('alice', 'sf_permission_policy', { team_name: 'acme', doc: { Policy: 'p', Statement: [{ Effect: 'Deny', Action: 'sf:Manage*' }] } }), /nobody could change it back/);
  assert.match(rpc('carol', 'sf_permission_policy', { team_name: 'acme', doc: { Policy: 'p', Statement: [{ Effect: 'Deny', Action: 'sf:ReadSession' }] } }).error, /ManagePolicies/);
  assert.deepEqual(rpc('ben', 'sf_permission_ls', { team_name: 'acme' }).policies.map((p: any) => p.name), ['payments-private']);
  assert.equal(rpc('alice', 'sf_permission_policy_rm', { team_name: 'acme', policy_name: 'payments-private' }).removed, 'payments-private');
  assert.equal(check('ben', 'sf:ReadTranscript', 'sfn:acme:session/carol-pay'), 'ALLOW');
});

test('guardrails match the repo and full working folder even for an admin', { skip }, () => {
  const messages = () => sees('ben', "select session_id from public.sf_messages where session_id = 'carol-pay'");
  assert.deepEqual(messages(), ['carol-pay']);
  const doc = { Policy: 'private-folders', Statement: [
    { Effect: 'Deny', Action: 'sf:ReadTranscript', Condition: { StringLike: { 'sf:Repo': 'payments-*' } } },
    { Effect: 'Deny', Action: 'sf:ReadSession', Condition: { StringLike: { 'sf:Path': '*/carol/code/*' } } },
  ] };
  // A Windows folder's own name counts too, and a project finds it by that.
  pg.as(id('dan'), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('dan-win', '${machine('dan')}', 'claude', 'w', 'win', 'p1.' || jsonb_build_object('cwd', 'C:\\code\\payments-win')::text, now());`);
  assert.equal(pg.sql(`select project from public.sf_sessions where id = 'dan-win'`), 'payments');
  rpc('alice', 'sf_permission_policy', { team_name: 'acme', doc });
  try {
    assert.equal(check('ben', 'sf:ReadTranscript', 'sfn:acme:session/dan-pay'), 'DENY');
    assert.equal(check('ben', 'sf:ReadTranscript', 'sfn:acme:session/dan-win'), 'DENY');
    assert.deepEqual(messages(), []);
    assert.deepEqual(sees('ben', "select session_id from public.sf_messages where session_id = 'dan-pay'"), ['dan-pay']);
  } finally {
    rpc('alice', 'sf_permission_policy_rm', { team_name: 'acme', policy_name: doc.Policy });
    pg.sql(`delete from public.sf_sessions where id = 'dan-win'`);
  }
});

test('grants that end by themselves (--until)', { skip }, () => {
  const soon = new Date(Date.now() + 3600_000).toISOString();
  assert.equal(rpc('ben', 'sf_permission_grant', { team_name: 'acme', who: email('fay'), role_name: 'Member', on_scope: 'project:payments', until: soon }).until.slice(0, 13), soon.slice(0, 13));
  assert.ok(sees('fay', 'select id from public.sf_sessions').includes('dan-pay2'));
  assert.ok(rpc('ben', 'sf_permission_ls', { team_name: 'acme' }).grants.some((g: any) => g.who === `user:${email('fay')}` && g.until));
  // Past its time it stops at once, and the next sweep takes it out (logged).
  pg.sql(`update public.sf_grants set until = now() - interval '1 second' where until is not null; update public.sf_bindings set expires_at = now() - interval '1 second' where expires_at is not null;`);
  assert.ok(!sees('fay', 'select id from public.sf_sessions').includes('dan-pay2'));
  pg.sql('select public.sf_expire_grants()');
  assert.equal(pg.sql(`select count(*) from public.sf_bindings where expires_at is not null`), '0');
  assert.equal(pg.sql(`select detail ->> 'change' from public.sf_audit order by id desc limit 1`), 'expired');
  assert.match(rpcError('ben', 'sf_permission_grant', { team_name: 'acme', who: email('fay'), role_name: 'Member', on_scope: 'team', until: '2020-01-01T00:00:00Z' }), /--until/);
  // An Owner for a while can't leave the team without one for good, nor act as Owner after their time.
  const owner = (who: Who, args: object = {}) => ({ team_name: 'acme', who: email(who), role_name: 'Owner', on_scope: 'team', ...args });
  rpc('alice', 'sf_permission_grant', owner('fay', { until: soon }));
  assert.match(rpcError('fay', 'sf_permission_grant', owner('alice', { undo: true })), /last Owner/);
  assert.match(rpcError('fay', 'sf_permission_grant', owner('alice', { until: soon })), /last Owner/);
  pg.sql(`update public.sf_grants set until = now() - interval '1 second' where until is not null;`);
  assert.match(rpc('fay', 'sf_permission_team_rm', { team_name: 'acme' }).error, /only an Owner/);
  assert.ok(rpc('alice', 'sf_permission_grant', owner('fay', { undo: true })).revoked);
});

test('team machines: their sessions are the team\'s, and the offer is the owner\'s', { skip }, () => {
  const put = (p: Who, args: Record<string, unknown>) => rpc(p, 'sf_permission_machine', { team_name: 'acme', ...args });
  assert.throws(() => pg.as(id('carol'), `update public.sf_machines set team_commands = true where id = '${machine('carol')}';`), /sf team put machine/);
  // Which machines are the team's is for those who hold sf:ManageMachine (Owner, Admin, or a role of the team's own), and a no is logged.
  const denied = () => pg.sql(`select count(*) from public.sf_audit where action = 'sf:ManageMachine' and decision = 'DENY'`);
  const before = Number(denied());
  for (const p of ['carol', 'dan', 'fay'] as Who[]) {
    assert.match(put(p, { machine_name: `${p}-laptop`, commands: true, start: true }).error, /Not allowed: sf:ManageMachine on sfn:acme:team/, p);
  }
  assert.equal(Number(denied()), before + 3);
  assert.equal(pg.sql(`select count(*) from public.sf_machines where team_id is not null or team_commands or team_start or team_offer is not null`), '0');
  assert.equal(check('carol', 'sf:ManageMachine', 'sfn:acme:team'), 'DENY');
  rpc('alice', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'host', Description: 'Puts their machines in the team', Actions: ['sf:ManageMachine'] } });
  rpc('alice', 'sf_permission_grant', { team_name: 'acme', who: email('carol'), role_name: 'host', on_scope: 'team' });
  assert.equal(check('carol', 'sf:ManageMachine', 'sfn:acme:team'), 'ALLOW');
  assert.match(rpcError('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'dan-laptop' }), /none of your machines/);
  assert.match(rpcError('solo', 'sf_permission_machine', { team_name: 'acme', machine_name: 'solo-laptop' }), /no team acme/);
  pg.as(id('carol'), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('carol-misc', '${machine('carol')}', 'claude', 'default', 'm', 'p1.{"cwd":"/tmp/misc"}', now());`);
  assert.equal(pg.sql(`select coalesce(team_id::text, 'personal') from public.sf_sessions where id = 'carol-misc'`), 'personal');
  // What an add-on brought is on the same machine, even with a folder the team has: it stays its owner's (looked at below, once the machine is the team's).
  pg.as(id('carol'), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('carol-chat', '${machine('carol')}', 'whatsapp', 'default', 'c', 'p1.{"cwd":"/x/payments-api"}', now());`);
  const duplicate = '00000000-0000-0000-0000-000000009999';
  pg.as(id('carol'), `insert into public.sf_machines (id, name, platform) values ('${duplicate}', 'CAROL-LAPTOP', 'test')`);
  assert.match(rpcError('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', commands: true }), /sf machines rename/);
  assert.equal(pg.sql(`select count(*) from public.sf_machines where owner_id = '${id('carol')}' and team_id is not null`), '0');
  pg.sql(`delete from public.sf_machines where id = '${duplicate}'`);
  const linked = put('carol', { machine_name: 'carol-laptop' });
  const team = pg.sql(`select id from public.sf_teams where name = 'acme'`);
  assert.deepEqual(linked, { machine: 'carol-laptop', machine_id: machine('carol'), team: 'acme', team_id: team, offer: linked.offer, commands: false, start: false, sessions: 2 });
  pg.as(id('carol'), `update public.sf_sessions set meta = 'p1.{"title":"Ana","cwd":"/x/payments-api"}', team_id = '${team}' where id = 'carol-chat';`);
  assert.equal(pg.sql(`select coalesce(team_id::text, 'personal') || coalesce(project, '') from public.sf_sessions where id = 'carol-chat'`), 'personal');
  assert.ok(sees('carol', 'select id from public.sf_sessions').includes('carol-chat') && !sees('ben', 'select id from public.sf_sessions').includes('carol-chat'));
  // Nor can its owner share it by its id.
  assert.match(rpcError('carol', 'sf_permission_session', { team_name: 'acme', session: 'carol-chat' }), /an add-on brought this session, and those are never shared/);
  pg.sql(`delete from public.sf_sessions where id = 'carol-chat'`);
  assert.equal(linked.offer, pg.sql(`select team_offer from public.sf_machines where id = '${machine('carol')}'`));
  assert.equal(pg.sql(`select coalesce(project, 'none') from public.sf_sessions where id = 'carol-misc' and team_id is not null`), 'none');
  // Ben (Admin) sees the team's machines; carol-misc is a team session with no project.
  assert.ok(sees('ben', 'select id from public.sf_sessions').includes('carol-misc'));
  assert.ok(rpc('ben', 'sf_permission_ls', { team_name: 'acme' }).machines.some((m: any) => m.name === 'carol-laptop' && m.owner === email('carol')));
  // A guardrail can hide a machine.
  const names = () => sees('ben', 'select name from public.sf_machines');
  assert.ok(names().includes('carol-laptop') && names().includes('dan-laptop'));
  rpc('alice', 'sf_permission_policy', { team_name: 'acme', doc: { Policy: 'no-carol', Statement: [{ Effect: 'Deny', Action: 'sf:ListMachines', Condition: { StringEquals: { 'sf:Machine': 'carol-laptop' } } }] } });
  assert.ok(!names().includes('carol-laptop') && names().includes('dan-laptop'));
  assert.ok(!rpc('ben', 'sf_permission_ls', { team_name: 'acme' }).machines.some((m: any) => m.name === 'carol-laptop'));
  rpc('alice', 'sf_permission_policy_rm', { team_name: 'acme', policy_name: 'no-carol' });
});

test('a machine\'s offer is a new one with every change, and nothing but that change sets it', { skip }, () => {
  // The machine agrees to one offer with its owner's keys (remote.json). So whoever holds only the sign-in must not
  // be able to bring back an offer it agreed to: not by writing the column, not by making the same offer again.
  const put = (args: Record<string, unknown> = {}) => rpc('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', ...args });
  const offer = () => pg.sql(`select coalesce(team_offer::text, 'none') from public.sf_machines where id = '${machine('carol')}'`);
  const seen = new Set<string>();
  const fresh = (what: string) => {
    const o = offer();
    assert.match(o, /^[0-9a-f-]{36}$/, what);
    assert.ok(!seen.has(o), `${what}: an offer came back`);
    seen.add(o);
    return o;
  };
  const first = fresh('in the team');
  // Said again as it is: the same offer, so running the command twice ends no yes.
  assert.equal(put().offer, first);
  // Nobody writes the column: the owner's sign-in, an upsert like the heartbeat's, or the database's own owner.
  const other = '0ffe0000-0000-4000-8000-000000000009';
  pg.as(id('carol'), `update public.sf_machines set team_offer = '${other}', last_seen = now() where id = '${machine('carol')}'`);
  assert.equal(offer(), first);
  pg.as(id('carol'), `update public.sf_machines set team_offer = null where id = '${machine('carol')}'`);
  assert.equal(offer(), first);
  pg.as(id('carol'), `insert into public.sf_machines (id, name, platform, last_seen, team_offer) values ('${machine('carol')}', 'carol-laptop', 'darwin', now(), '${other}')
    on conflict (id) do update set last_seen = excluded.last_seen, team_offer = excluded.team_offer`);
  assert.equal(offer(), first);
  pg.sql(`update public.sf_machines set team_offer = '${other}' where id = '${machine('carol')}'`);
  assert.equal(offer(), first);
  // Each change is a new offer: on, off, on again, out of the team and back in.
  assert.equal(put({ commands: true }).offer, fresh('commands on'));
  assert.equal(put({ commands: true, start: true }).offer, fresh('new sessions too'));
  // What a call leaves out is off: it says the whole offer.
  assert.deepEqual([put({ start: true }).commands, pg.sql(`select team_commands from public.sf_machines where id = '${machine('carol')}'`)], [false, 'f']);
  fresh('commands left out');
  put();
  fresh('both off');
  put({ commands: true, start: true });
  fresh('both on again');
  const out = put({ join_team: false });
  assert.deepEqual([out.team, out.team_id, out.commands, out.start], [null, null, false, false]);
  assert.equal(out.offer, fresh('out of the team'));
  put({ commands: true });
  fresh('back in');
  // The row deleted and put back holds no offer, and a write of one with it is undone; the next change makes a new one.
  const dup = '00000000-0000-0000-0000-000000009998';
  pg.as(id('carol'), `insert into public.sf_machines (id, name, platform, team_offer) values ('${dup}', 'spare', 'test', '${first}')`);
  assert.equal(pg.sql(`select coalesce(team_offer::text, 'none') from public.sf_machines where id = '${dup}'`), 'none');
  const acme = pg.sql(`select id from public.sf_teams where name = 'acme'`);
  assert.throws(() => pg.as(id('carol'), `insert into public.sf_machines (id, name, platform, team_id, team_commands) values ('00000000-0000-0000-0000-000000009997', 'spare2', 'test', '${acme}', true)`), /sf team put machine/);
  pg.sql(`delete from public.sf_machines where id = '${dup}'`);
  // Who lost the action can still take their machine out, and nothing else.
  rpc('alice', 'sf_permission_grant', { team_name: 'acme', who: email('carol'), role_name: 'host', on_scope: 'team', undo: true });
  assert.match(put({ commands: true, start: true }).error, /Not allowed: sf:ManageMachine/);
  assert.equal(offer(), [...seen].at(-1));
  assert.equal(put({ join_team: false }).team, null);
  fresh('taken out without the action');
  rpc('alice', 'sf_permission_grant', { team_name: 'acme', who: email('carol'), role_name: 'host', on_scope: 'team' });
  put();
  fresh('in again');
  // Every other way out of a team is a change too (sf_unlink_machines).
  pg.sql(`select public.sf_unlink_machines((select id from public.sf_teams where name = 'acme'), '${id('carol')}')`);
  fresh('unlinked');
  put();
});

test('a project by machine name: no pattern of wildcards alone, and a rename moves the sessions', { skip }, () => {
  for (const all of ['*', '**', '?*', '/*', '*/*']) {
    assert.match(rpcError('alice', 'sf_permission_project', { team_name: 'acme', project_name: 'all', repos: [all] }), /only wildcards/, all);
  }
  rpc('alice', 'sf_permission_project', { team_name: 'acme', project_name: 'eves', machines: ['eve-*'] });
  pg.as(id('eve'), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('eve-x', '${machine('eve')}', 'claude', 'd', 'x', 'p1.{"cwd":"/tmp/x"}', now());`);
  const project = () => pg.sql(`select coalesce(project, 'none') from public.sf_sessions where id = 'eve-x'`);
  assert.equal(project(), 'eves');
  pg.as(id('eve'), `update public.sf_machines set name = 'private' where id = '${machine('eve')}'`);
  assert.equal(project(), 'none');
  // One of wildcards alone, put there past the check that refuses it, shares nothing.
  pg.sql(`update public.sf_projects set repos = '{*/*}', machines = '{}' where name = 'eves'; select public.sf_replace(array['${id('eve')}'::uuid])`);
  assert.equal(project(), 'none');
  pg.sql(`delete from public.sf_sessions where id = 'eve-x'; update public.sf_machines set name = 'eve-laptop' where id = '${machine('eve')}'`);
  rpc('alice', 'sf_permission_project_rm', { team_name: 'acme', project_name: 'eves' });
});

test('commands to a teammate\'s session: checked, consented, logged, and only through the database', { skip }, () => {
  const send = (p: Who, kind: string, session: string | null, target = machine('carol')) => {
    const cmd = `00000000-0000-0000-0000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`;
    return { cmd, out: rpc(p, 'sf_team_command', { id: cmd, target, sender: machine(p), kind, body: 'x1.sealed', sig: 'sig', session }) };
  };
  // Ben may (Admin), but Carol's machine doesn't take team commands yet.
  assert.match(send('ben', 'send', 'carol-pay').out.error, /doesn't take commands from the team/);
  rpc('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', commands: true });
  const sent = send('ben', 'send', 'carol-pay');
  assert.deepEqual(sent.out, { queued: sent.cmd });
  assert.match(send('dan', 'send', 'carol-pay').out.error, /Not allowed: sf:SendMessage/); // Member: no SendMessage
  assert.match(rpcError('fay', 'sf_team_command', { id: sent.cmd.replace(/.$/, 'f'), target: machine('carol'), sender: machine('fay'), kind: 'send', body: 'b', sig: 's', session: 'dan-pay2' }), /no such session/);
  assert.match(send('ben', 'upgrade', null).out.error, /can't go to a teammate's machine/);
  assert.match(send('carol', 'send', 'carol-pay').out.error, /your own machine/);
  // The row is Carol's to answer and Ben's to read back; nobody else sees it.
  assert.equal(pg.as(id('carol'), `select sender_owner || ' ' || kind || ' ' || session_id from public.sf_commands where id = '${sent.cmd}'`), `${id('ben')} send carol-pay`);
  assert.equal(pg.as(id('ben'), `select count(*) from public.sf_commands where id = '${sent.cmd}'`), '1');
  assert.equal(pg.as(id('fay'), `select count(*) from public.sf_commands where id = '${sent.cmd}'`), '0');
  const asked = () => JSON.parse(pg.as(id('carol'), `select public.sf_command_sender('${sent.cmd}')::text`));
  const sender = asked();
  assert.equal(sender.email, email('ben'));
  assert.equal(sender.allowed, true);
  // The machine is told through which team, and which offer its row holds now: it takes the command only if it agreed to that one.
  const offer = () => pg.sql(`select team_offer from public.sf_machines where id = '${machine('carol')}'`);
  assert.deepEqual([sender.team, sender.offer], [pg.sql(`select id from public.sf_teams where name = 'acme'`), offer()]);
  rpc('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', commands: true, start: true });
  assert.notEqual(asked().offer, sender.offer, 'a changed offer is another one, also for a command sent before');
  assert.equal(asked().offer, offer());
  rpc('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', commands: true });
  // A message that answers a question the session asks is an approval: Ben's may (Admin has sf:Approve),
  // one from someone who may only send may not.
  assert.equal(sender.answers, true);
  rpc('ben', 'sf_permission_role', { team_name: 'acme', doc: { Role: 'talker', Extends: ['Member'], Actions: ['sf:SendMessage'] } });
  rpc('ben', 'sf_permission_grant', { team_name: 'acme', who: email('dan'), role_name: 'talker', on_scope: 'project:payments' });
  const talk = send('dan', 'send', 'carol-pay');
  const talker = JSON.parse(pg.as(id('carol'), `select public.sf_command_sender('${talk.cmd}')::text`));
  assert.deepEqual([talker.allowed, talker.answers], [true, false]);
  rpc('ben', 'sf_permission_grant', { team_name: 'acme', who: email('dan'), role_name: 'talker', on_scope: 'project:payments', undo: true });
  rpc('ben', 'sf_permission_role_rm', { team_name: 'acme', role_name: 'talker' });
  assert.equal(JSON.parse(pg.as(id('carol'), `select public.sf_command_sender('${talk.cmd}')::text`)).allowed, false);
  assert.match(pg.tryAs(id('ben'), `select public.sf_command_sender('${sent.cmd}')`).error ?? '', /no such command/);
  // Only the answer changes, and nobody puts in a teammate's command but sf_team_command.
  pg.as(id('carol'), `update public.sf_commands set status = 'done', result = 'r', result_sig = 's' where id = '${sent.cmd}';`);
  assert.throws(() => pg.as(id('carol'), `update public.sf_commands set body = 'other' where id = '${sent.cmd}';`), /only the answer/);
  assert.throws(() => pg.as(id('carol'), `insert into public.sf_commands (id, target_machine, sender_machine, body, sig, sender_owner) values (gen_random_uuid(), '${machine('carol')}', '${machine('carol')}', 'b', 's', '${id('ben')}');`), /sf_team_command/);
  // A command that still waits is its sender's to take back, and nobody else's; one that was taken stays.
  const waits = send('ben', 'send', 'carol-pay');
  const drop = (p: Who, cmd: string) => pg.as(id(p), `delete from public.sf_commands where id = '${cmd}' returning id;`);
  assert.equal(drop('fay', waits.cmd), '');
  assert.equal(drop('ben', sent.cmd), '');
  assert.equal(drop('ben', waits.cmd), waits.cmd);
  // One for a machine that never comes back counts against its sender only for the day in which it could still run.
  const stale = (n: number, age: string, sender: Who | null) => pg.sql(`select set_config('sf.vouch', 'on', false) \\g /dev/null
    insert into public.sf_commands (id, owner_id, target_machine, sender_machine, body, sig, sender_owner, kind, session_id, created_at, updated_at)
    select gen_random_uuid(), '${id('carol')}', '${machine('carol')}', '${machine(sender ?? 'carol')}', 'x1.b', 's', ${sender ? `'${id(sender)}', 'send', 'carol-pay'` : 'null, null, null'},
      now() - interval '${age}', now() - interval '${age}' from generate_series(1, ${n});`);
  const queued = (where: string) => pg.sql(`select count(*) from public.sf_commands where status = 'queued' and ${where}`);
  stale(100, '26 hours', 'ben');
  stale(1, '26 hours', null);
  stale(1, '23 hours', null);
  assert.match(rpcError('ben', 'sf_team_command', { id: sent.cmd.replace(/.$/, 'd'), target: machine('carol'), sender: machine('ben'), kind: 'send', body: 'b', sig: 's', session: 'carol-pay' }), /100 commands to teammates are already waiting/);
  pg.sql('select public.sf_prune_remote()');
  assert.equal(queued(`sender_owner = '${id('ben')}'`), '0');
  assert.ok(send('ben', 'send', 'carol-pay').out.queued);
  // Her own that could still run stays for her machine, and so does an answer, for a week.
  assert.equal(queued(`sender_owner is null and target_machine = '${machine('carol')}'`), '1');
  assert.equal(pg.sql(`select status from public.sf_commands where id = '${sent.cmd}'`), 'done');
  // Consent taken back: what is still waiting is refused when it arrives.
  const late = send('ben', 'stop', 'carol-pay');
  rpc('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', commands: false });
  assert.equal(JSON.parse(pg.as(id('carol'), `select public.sf_command_sender('${late.cmd}')::text`)).allowed, false);
  // Starting sessions on a team machine: sf:StartSession, and its own consent.
  assert.match(send('ben', 'start', null).out.error, /doesn't take new sessions/);
  rpc('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', start: true });
  assert.ok(send('ben', 'start', null).out.queued);
  assert.match(send('dan', 'start', null).out.error, /Not allowed: sf:StartSession/);
  // A rule about machines, or about whose they are, holds before there is a session.
  for (const [key, value, takes] of [['sf:Machine', 'carol-laptop', true], ['sf:Machine', 'other', false], ['sf:Owner', email('carol'), true]] as const) {
    const guard = (undo: boolean) => pg.sql(`${undo ? `delete from public.sf_policies where name = 'no-start'` : `insert into public.sf_policies (team_id, name, statements) select id, 'no-start', '${JSON.stringify([{ Effect: 'Deny', Action: 'sf:StartSession', Condition: { StringEquals: { [key]: value } } }])}'::jsonb from public.sf_teams where name = 'acme'`};
      select public.sf_compile(id) from public.sf_teams where name = 'acme';`);
    guard(false);
    const { out } = send('ben', 'start', null);
    assert.equal(/Not allowed: sf:StartSession/.test(out.error ?? ''), takes, `${key} ${value}: ${JSON.stringify(out)}`);
    guard(true);
  }
  assert.match(rpcError('ben', 'sf_team_command', { id: sent.cmd.replace(/.$/, 'e'), target: machine('dan'), sender: machine('ben'), kind: 'start', body: 'b', sig: 's' }), /no such machine/);
  assert.ok(Number(pg.sql(`select count(*) from public.sf_audit where action = 'sf:SendMessage' and detail ->> 'command' = '${sent.cmd}'`)) === 1);
  // Live events sealed for Ben reach Ben only.
  pg.as(id('carol'), `insert into public.sf_live (id, session_id, machine_id, body, sig, reader, reader_machine) values (gen_random_uuid(), 'carol-pay', '${machine('carol')}', 'x1.b', 's', '${id('ben')}', '${machine('ben')}');`);
  assert.equal(pg.as(id('ben'), `select count(*) from public.sf_live where session_id = 'carol-pay'`), '1');
  assert.equal(pg.as(id('fay'), `select count(*) from public.sf_live`), '0');
  // Sent again after a lost answer (live_send in the sf API): the row that is there stays, without an error.
  const again = `insert into public.sf_live (id, session_id, machine_id, body, sig) values ('${sent.cmd}', 'carol-pay', '${machine('carol')}', 'x1.b', 's') on conflict (id) do nothing;`;
  pg.as(id('carol'), again);
  pg.as(id('carol'), again);
  assert.equal(pg.sql(`select count(*) from public.sf_live where id = '${sent.cmd}'`), '1');
  rpc('carol', 'sf_permission_machine', { team_name: 'acme', machine_name: 'carol-laptop', join_team: false });
  assert.equal(pg.sql(`select coalesce(team_id::text, 'personal') from public.sf_sessions where id = 'carol-misc'`), 'personal');
  assert.equal(pg.sql(`select team_commands or team_start from public.sf_machines where id = '${machine('carol')}'`), 'f');
  pg.sql(`delete from public.sf_sessions where id = 'carol-misc'`);
});

test('access nobody used, to take back', { skip }, () => {
  rpc('alice', 'sf_permission_member', { team_name: 'acme', who: email('hal') });
  rpc('hal', 'sf_permission_member', { team_name: 'acme', who: 'me' });
  rpc('ben', 'sf_permission_grant', { team_name: 'acme', who: email('hal'), role_name: 'Viewer', on_scope: 'project:website' });
  pg.sql(`update public.sf_machines set last_seen = now() - interval '60 days' where id = '${machine('hal')}';
    update public.sf_members set joined_at = now() - interval '60 days' where email = '${email('hal')}';`);
  assert.deepEqual(rpc('ben', 'sf_permission_unused', { team_name: 'acme', days: 30 }).map((u: any) => [u.email, u.grants]), [[email('hal'), [{ role: 'Viewer', on: 'project:website' }]]]);
  assert.match(rpcError('dan', 'sf_permission_unused', { team_name: 'acme', days: 30 }), /ReadPermissions/);
});

test('stored files: only their owner reaches them, whatever other policies the project has', { skip }, () => {
  pg.sql(`insert into storage.objects (bucket_id, name) values ('sf-traces', '${id('dan')}/dan-pay/c0'), ('sf-traces', '${id('carol')}/carol-pay/c0'), ('photos', 'cat.png')`);
  assert.equal(pg.sql(`select public from storage.buckets where id = 'sf-traces'`), 'f');
  const names = 'select name from storage.objects order by name';
  const stranger = () => pg.sql(`begin; set local role anon; ${names}; commit;`);
  assert.equal(stranger(), '');
  assert.deepEqual(sees('dan', names), [`${id('dan')}/dan-pay/c0`]);
  // Another app in the project opens everything it can: its own files, never these.
  pg.sql('create policy other_app on storage.objects for all to public using (true) with check (true)');
  assert.equal(stranger(), 'cat.png');
  assert.deepEqual(sees('dan', names), [`${id('dan')}/dan-pay/c0`, 'cat.png']);
  assert.match(pg.tryAs(id('dan'), `insert into storage.objects (bucket_id, name) values ('sf-traces', '${id('carol')}/carol-pay/c1')`).error ?? '', /row-level security/);
  pg.sql(`drop policy other_app on storage.objects; delete from storage.objects`);
});

test('a revoked machine\'s sessions are still trashed, restored and pruned, and get nothing new', { skip }, () => {
  const [solo, lost] = [id('solo'), '00000000-0000-0000-0000-0000000002f0'];
  const as = (q: string) => pg.as(solo, q);
  // Its title holds a null character, which jsonb refuses and sf_json reads.
  as(`insert into public.sf_machines (id, name, platform) values ('${lost}', 'lost', 'darwin');
    insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, chunks, updated_at)
      values ('lost-1', '${lost}', 'claude', 'default', 'lost-1', 'p1.{"local":true,"title":"a\\u0000b"}', 'p1.["c0"]', now());
    insert into public.sf_messages (session_id, seq, body) values ('lost-1', 0, 'p1.{"role":"user","text":"hi"}');
    insert into public.sf_files (id, session_id, machine_id, path, name) values ('lost-f', 'lost-1', '${lost}', 'a.md', 'h1');
    insert into storage.objects (bucket_id, name) values ('sf-traces', '${solo}/lost-1/c0');
    update public.sf_machines set revoked_at = now() where id = '${lost}';`);
  // sf rm, sf restore.
  assert.equal(as(`update public.sf_sessions set deleted_at = now() where id = 'lost-1' and owner_id = '${solo}' returning id`), 'lost-1');
  assert.equal(as(`update public.sf_sessions set deleted_at = null where id = 'lost-1' and owner_id = '${solo}' returning id`), 'lost-1');
  // sf sync prune: the row lets go of its files, they are deleted, and the row forgets them.
  assert.equal(as(`select public.sf_prune('lost-1', 'p1.["c0"]', false)`), 't');
  assert.equal(as(`delete from storage.objects where name = '${solo}/lost-1/c0' returning 1`), '1');
  assert.equal(as(`select public.sf_prune('lost-1', 'p1.["c0"]', true)`), 't');
  // Nothing new is written for it.
  const no = (q: string) => assert.match(pg.tryAs(solo, q).error ?? '', /row-level security/, q);
  no(`insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('lost-2', '${lost}', 'claude', 'default', 'lost-2', 'p1.{}', now())`);
  no(`insert into public.sf_messages (session_id, seq, body) values ('lost-1', 1, 'p1.{}')`);
  no(`insert into public.sf_steps (session_id, seq, turn, body) values ('lost-1', 1, 0, 'p1.[]')`);
  no(`insert into public.sf_files (id, session_id, machine_id, path, name) values ('lost-g', 'lost-1', '${lost}', 'b.md', 'h2')`);
  no(`insert into storage.objects (bucket_id, name) values ('sf-traces', '${solo}/lost-1/c1')`);
  // What is there can be changed and removed, but stays with a machine and a session of the person's.
  assert.equal(as(`update public.sf_messages set body = 'p1.{"role":"user","text":"hello"}' where session_id = 'lost-1' returning seq`), '0');
  no(`update public.sf_sessions set machine_id = '${machine('dan')}' where id = 'lost-1'`);
  no(`update public.sf_messages set session_id = 'dan-pay' where session_id = 'lost-1'`);
  no(`update public.sf_files set session_id = 'dan-pay', machine_id = '${machine('dan')}' where id = 'lost-f'`);
  assert.equal(as(`delete from public.sf_files where id = 'lost-f' returning id`), 'lost-f');
  // Still only its owner.
  assert.equal(pg.as(id('dan'), `update public.sf_sessions set deleted_at = now() where id = 'lost-1' returning id`), '');
  assert.equal(as(`delete from public.sf_sessions where id = 'lost-1' returning id`), 'lost-1');
});

test('skills outlive the machine that saved them', { skip }, () => {
  const [gus, old, kept] = [id('gus'), '00000000-0000-0000-0000-0000000002f1', '00000000-0000-0000-0000-0000000002f2'];
  const save = (machine: string, body: string, name = 'deploy') => pg.as(gus, `select public.sf_skill_save('${name}', 'how to deploy', '${body}', '${machine}')`);
  pg.as(gus, `insert into public.sf_machines (id, name, platform) values ('${old}', 'old', 'darwin'), ('${kept}', 'kept', 'darwin')`);
  assert.deepEqual([save(old, 'one'), save(old, 'two'), save(old, 'x', 'notes')], ['1', '2', '1']);
  pg.as(gus, `update public.sf_machines set revoked_at = now() where id = '${old}'`);
  // Another machine saves on top, removes and brings back what the revoked one saved.
  assert.equal(save(kept, 'three'), '3');
  assert.equal(pg.as(gus, `update public.sf_skills set deleted_at = now(), machine_id = '${kept}' where name = 'deploy' returning version`), '3');
  assert.equal(pg.as(gus, `update public.sf_skills set deleted_at = null, machine_id = '${kept}' where name = 'deploy' returning version`), '3');
  assert.equal(pg.as(gus, `select string_agg(version::text, ',' order by version) from public.sf_skill_versions where name = 'deploy'`), '1,2');
  // A save still names a machine that isn't revoked.
  assert.match(pg.tryAs(gus, `select public.sf_skill_save('deploy', 'how to deploy', 'four', '${old}')`).error ?? '', /row-level security/);
  // The same once the machine's row is gone altogether (the skill's machine is then empty).
  pg.sql(`delete from public.sf_machines where id = '${old}'`);
  assert.equal(save(kept, 'y', 'notes'), '2');
  assert.equal(pg.as(gus, `delete from public.sf_skill_versions where name = 'notes' returning version`), '1');
  pg.sql(`delete from public.sf_skills where owner_id = '${gus}'; delete from public.sf_machines where id = '${kept}'`);
});

test('a token with a scope reads no more than it, own sessions included', { skip }, () => {
  const session = '00000000-0000-0000-0000-00000000aaaa';
  pg.sql(`insert into auth.sessions (id, user_id) values ('${session}', '${id('dan')}');
    insert into public.sf_tokens (owner_id, name, token_hash, refresh_token, session_id, scope)
    values ('${id('dan')}', 'agent', 'h1', 'r', '${session}', '{"projects": ["payments"], "actions": ["sf:ListSessions", "sf:ReadSession"]}')`);
  const asToken = (q: string) => pg.as(id('dan'), q, { session_id: session }).split('\n').filter(Boolean);
  assert.deepEqual(asToken('select id from public.sf_sessions order by id'), ['carol-pay', 'dan-pay', 'dan-pay2']); // no dan-side (personal), no fay-web
  assert.deepEqual(asToken('select session_id from public.sf_messages order by 1'), ['carol-pay', 'dan-pay']);
  const hits = `select distinct session_id from public.sf_search_hits(websearch_to_tsquery('english', 'refund or work or website')) order by 1`;
  assert.deepEqual(asToken(hits), ['carol-pay', 'dan-pay']);
  assert.ok(sees('dan', hits).includes('dan-side'), 'without the scope, their own personal session too');
  assert.deepEqual(asToken('select session_id from public.sf_files'), []); // ReadFiles isn't in its actions
  assert.equal(pg.as(id('dan'), `select coalesce(public.sf_team_read('dan-pay', 'sf:ReadTranscript')::text, 'refused')`, { session_id: session }), 'refused');
  assert.equal(JSON.parse(pg.as(id('dan'), `select public.sf_permission_check('sf:ReadSession', 'sfn:acme:session/fay-web')::text`, { session_id: session })).sid, 'TokenScope');
  // The same person signed in on a machine: everything, as before.
  assert.ok(sees('dan', 'select id from public.sf_sessions').includes('dan-side'));
  // What sf-api asks before it shows a session's last message or its plan: which of these have a message this
  // caller can read. The policies answer, so a token that may only list sessions gets none of them.
  const readable = (jwt?: Record<string, unknown>) =>
    pg.as(id('dan'), `select id from public.sf_readable_sessions(array['carol-pay', 'dan-pay', 'dan-pay2', 'dan-side', 'fay-web', 'solo-1', 'none']) order by 1`, jwt).split('\n').filter(Boolean);
  assert.deepEqual(readable(), sees('dan', 'select distinct session_id from public.sf_messages order by 1'));
  assert.ok(readable().includes('dan-side') && !readable().includes('solo-1') && !readable().includes('dan-pay2'), 'his own, nobody else\'s, and none without a message');
  assert.deepEqual(readable({ session_id: session }), ['carol-pay', 'dan-pay']);
  pg.sql(`update public.sf_tokens set scope = '{"actions": ["sf:ListSessions"]}' where session_id = '${session}'`);
  assert.ok(asToken('select id from public.sf_sessions').includes('dan-side'), 'it lists them');
  assert.deepEqual(readable({ session_id: session }), []);
  pg.sql(`update public.sf_tokens set scope = '{"projects": ["payments"], "actions": ["sf:ListSessions", "sf:ReadSession"]}' where session_id = '${session}'`);
  assert.match(pg.tryAs(id('dan'), `set local role anon; select public.sf_readable_sessions(array['dan-pay'])`).error ?? '', /permission denied/);
  // What the scope reaches is put together from the caller's sessions and the team's, each found by its index.
  // One read with an "or" between the two goes through every session of the project, on every read with a token.
  const body = pg.sql(`select prosrc from pg_proc where oid = 'public.sf_token_sessions(text)'::regprocedure`).replace(/\bact\b/g, `'sf:ListSessions'`);
  const plan = pg.sql(`begin;\nselect set_config('request.jwt.claims', '${JSON.stringify({ sub: id('dan'), session_id: session })}', true) \\g /dev/null\nset local enable_seqscan = off;\nexplain ${body};\nrollback;`);
  assert.match(plan, /Append/, plan);
  assert.match(plan, /Index Cond: \(owner_id = /, plan);
  assert.doesNotMatch(plan, /Seq Scan on sf_sessions|Filter: \(\(?owner_id = [^\n]* OR /, plan);
  // The scope is looked up once for the statement. Named in a condition, it is asked for again at every session.
  assert.match(plan, /CTE Scan on t\b/, plan);
  assert.doesNotMatch(plan, /sf_token_scope\(\)/, plan);
  // sf trust rm ends every other sign-in, a token's too: it reads nothing from then on, with an hour left on its access token.
  pg.sql(`delete from auth.sessions where id = '${session}'`);
  assert.deepEqual(asToken('select id from public.sf_sessions'), []);
  assert.deepEqual(asToken('select session_id from public.sf_messages'), []);
});

test('removing someone takes everything at once', { skip }, () => {
  rpc('alice', 'sf_permission_grant', { team_name: 'acme', who: email('dan'), role_name: 'host', on_scope: 'team' });
  const offered = rpc('dan', 'sf_permission_machine', { team_name: 'acme', machine_name: 'dan-laptop', commands: true, start: true }).offer;
  assert.equal(rpc('ben', 'sf_permission_member_rm', { team_name: 'acme', who: email('dan') }).removed, email('dan'));
  assert.equal(pg.sql(`select count(*) from public.sf_sessions where owner_id = '${id('dan')}' and team_id is not null`), '0');
  assert.equal(pg.sql(`select count(*) from public.sf_machines where owner_id = '${id('dan')}' and (team_id is not null or team_commands or team_start)`), '0');
  assert.notEqual(pg.sql(`select team_offer from public.sf_machines where id = '${machine('dan')}'`), offered, 'and the offer his machine agreed to is over');
  assert.equal(pg.sql(`select count(*) from public.sf_group_members where user_id = '${id('dan')}'`), '0');
  assert.equal(pg.sql(`select count(*) from public.sf_grants where user_id = '${id('dan')}'`), '0');
  assert.deepEqual(sees('dan', 'select id from public.sf_sessions order by id'), ['dan-pay', 'dan-pay2', 'dan-side']);
  assert.deepEqual(sees('carol', 'select id from public.sf_sessions order by id'), ['carol-pay', 'fay-web']);
});

test('the audit log: who changed what, denials too, in an unbroken chain', { skip }, () => {
  const rows = pg.as(id('alice'), `select json_agg(l) from public.sf_permission_log('acme', 500) l;`);
  const list = JSON.parse(rows);
  assert.ok(list.some((r: any) => r.decision === 'DENY' && r.actor === email('carol')));
  assert.ok(list.some((r: any) => r.detail.change === 'removed' && r.detail.member === email('dan')));
  assert.ok(list.some((r: any) => r.action === 'sf:ReadTranscript' && r.resource === 'sfn:acme:session/carol-pay'));
  assert.match(pg.tryAs(id('fay'), `select * from public.sf_permission_log('acme', 5);`).error ?? '', /ReadAudit/);
  // Recomputing every hash from its row gives the stored ones.
  assert.equal(pg.sql(`
    select count(*) from public.sf_audit a
    where a.hash <> encode(sha256(convert_to(concat_ws('|', a.prev, a.team_id, a.at, a.actor, a.action, a.resource, a.decision, a.detail::text), 'UTF8')), 'hex')
       or a.prev is distinct from (select b.hash from public.sf_audit b where b.team_id = a.team_id and b.id < a.id order by b.id desc limit 1)`), '0');
  assert.throws(() => pg.sql(`update public.sf_audit set decision = 'ALLOW'`), /append-only/);
  assert.throws(() => pg.sql(`delete from public.sf_audit`), /append-only/);
});

test('removing the team makes its sessions personal again', { skip }, () => {
  assert.match(rpc('ben', 'sf_permission_team_rm', { team_name: 'acme' }).error, /only an Owner/);
  rpc('alice', 'sf_permission_machine', { team_name: 'acme', machine_name: 'alice-laptop', commands: true, start: true });
  assert.equal(rpc('alice', 'sf_permission_team_rm', { team_name: 'acme' }).removed, 'acme');
  assert.equal(pg.sql(`select count(*) from public.sf_machines where team_id is not null or team_commands or team_start`), '0');
  assert.equal(pg.sql(`select count(*) from public.sf_sessions where team_id is not null`), '0');
  assert.deepEqual(sees('carol', 'select id from public.sf_sessions order by id'), ['carol-pay']);
});

/** A team of its own for one test: alice makes it, the others join, and it shares the folders named quarry*. */
function team(name: string, members: Who[], base = 'none') {
  rpc('alice', 'sf_permission_team', { team_name: name, base });
  for (const p of members) {
    rpc('alice', 'sf_permission_member', { team_name: name, who: email(p) });
    rpc(p, 'sf_permission_member', { team_name: name, who: 'me' });
  }
  rpc('alice', 'sf_permission_project', { team_name: name, project_name: 'pay', repos: ['quarry*'] });
  return {
    grant: (by: Who, who: string, role_name: string, on_scope = 'team', more: Record<string, unknown> = {}) =>
      rpc(by, 'sf_permission_grant', { team_name: name, who: /[:@]/.test(who) ? who : email(who as Who), role_name, on_scope, ...more }),
    role: (by: Who, doc: unknown) => rpc(by, 'sf_permission_role', { team_name: name, doc }),
    roleError: (by: Who, doc: unknown) => rpcError(by, 'sf_permission_role', { team_name: name, doc }),
    group: (by: Who, group_name: string, more: Record<string, unknown> = {}) => rpc(by, 'sf_permission_group', { team_name: name, group_name, ...more }),
    policy: (doc: unknown) => rpc('alice', 'sf_permission_policy', { team_name: name, doc }),
    ls: (p: Who) => rpc(p, 'sf_permission_ls', { team_name: name }),
    may: (p: Who, action: string, resource = 'team') => check(p, action, `sfn:${name}:${resource}`),
    remove: () => rpc('alice', 'sf_permission_team_rm', { team_name: name }),
  };
}
const ahead = (hours: number) => new Date(Date.now() + hours * 3600_000).toISOString();

test('one session shared by its id: its owner\'s to share and to take back, and nothing else with it', { skip }, () => {
  const t = team('single', ['carol', 'dan', 'fay'], 'Viewer');
  const share = (p: Who, session: string, more: Record<string, unknown> = {}) => rpc(p, 'sf_permission_session', { team_name: 'single', session, ...more });
  const error = (p: Who, session: string, more: Record<string, unknown> = {}) => rpcError(p, 'sf_permission_session', { team_name: 'single', session, ...more });
  const listed = (p: Who) => sees(p, `select id from public.sf_sessions where owner_id <> '${id(p)}' order by id`);
  assert.deepEqual(listed('fay'), []);

  // Only by its owner, in a team they are in. Someone else's and one that isn't there look the same.
  assert.match(error('carol', 'dan-side'), /no session dan-side of yours/);
  assert.match(error('alice', 'dan-side'), /no session dan-side of yours/);
  assert.match(error('dan', 'nothing'), /no session nothing of yours/);
  assert.match(error('solo', 'solo-1'), /no team single/);
  assert.match(pg.tryAs(id('dan'), `insert into public.sf_shares select 'dan-side', team_id from public.sf_shares`).error ?? '', /permission denied/);
  assert.deepEqual(share('dan', 'dan-side'), { session: 'dan-side', team: 'single', project: null });

  // A Viewer of the team reads and finds that one, and no other of Dan's; and still can't change it or read its steps.
  assert.deepEqual(listed('fay'), ['dan-side']);
  assert.deepEqual(sees('fay', `select session_id from public.sf_messages where owner_id = '${id('dan')}'`), ['dan-side']);
  assert.deepEqual(sees('fay', `select session_id from public.sf_hybrid_search('refund') where session_id like 'dan%'`), ['dan-side']);
  assert.equal(t.may('fay', 'sf:ReadSession', 'session/dan-side'), 'ALLOW');
  assert.equal(t.may('fay', 'sf:ReadTranscript', 'session/dan-side'), 'DENY');
  assert.equal(t.may('fay', 'sf:ReadSession', 'session/dan-pay'), 'NOT_FOUND');
  assert.deepEqual(sees('solo', `select id from public.sf_sessions where id = 'dan-side'`), []);
  assert.deepEqual(t.ls('dan').shared, [{ session: 'dan-side', title: 'dan-side work' }]);
  assert.deepEqual(t.ls('fay').shared, []);
  // A guardrail holds for it too.
  t.policy({ Policy: 'no-side', Statement: [{ Effect: 'Deny', Action: 'sf:*Session*', Condition: { StringLike: { 'sf:Repo': 'side-*' } } }] });
  assert.deepEqual(listed('fay'), []);
  rpc('alice', 'sf_permission_policy_rm', { team_name: 'single', policy_name: 'no-side' });

  // The next upload leaves it shared, and a folder of the team's takes it in and lets it go again.
  pg.as(id('dan'), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at)
    values ('dan-side', '${machine('dan')}', 'claude', 'default', 'dan-side', 'p1.{"title":"dan-side work","cwd":"/Users/dan/code/side-thing","x":1}', now())
    on conflict (id) do update set meta = excluded.meta, updated_at = excluded.updated_at;`);
  assert.deepEqual(listed('fay'), ['dan-side']);
  rpc('alice', 'sf_permission_project', { team_name: 'single', project_name: 'side', repos: ['side-*'] });
  assert.equal(share('dan', 'dan-side').project, 'side');
  assert.deepEqual(share('dan', 'dan-side', { share: false }), { session: 'dan-side', team: 'single', project: 'side' });
  assert.match(error('dan', 'dan-side', { share: false }), /not shared with single by itself: it is there for its folder/);
  share('dan', 'dan-side');
  rpc('alice', 'sf_permission_project_rm', { team_name: 'single', project_name: 'side' });
  assert.deepEqual(listed('fay'), ['dan-side']);

  // One team at a time.
  const other = team('single-b', ['dan'], 'Viewer');
  assert.match(rpcError('dan', 'sf_permission_session', { team_name: 'single-b', session: 'dan-side' }), /in the team single already/);
  other.remove();

  // Taken back; and leaving ends it for good, so joining again shares nothing.
  assert.deepEqual(share('dan', 'dan-side', { share: false }), { session: 'dan-side', team: null, project: null });
  assert.deepEqual(listed('fay'), []);
  share('dan', 'dan-side');
  rpc('dan', 'sf_permission_member_rm', { team_name: 'single', who: 'me' });
  assert.deepEqual(listed('fay'), []);
  rpc('alice', 'sf_permission_member', { team_name: 'single', who: email('dan') });
  rpc('dan', 'sf_permission_member', { team_name: 'single', who: 'me' });
  rpc('dan', 'sf_permission_session', { team_name: 'single', session: 'dan-pay' });
  assert.deepEqual(listed('fay'), ['dan-pay']);
  const log = JSON.parse(pg.as(id('alice'), `select json_agg(l) from public.sf_permission_log('single', 500) l;`));
  assert.ok(log.some((r: any) => r.actor === email('dan') && r.resource === 'sfn:single:session/dan-side' && r.detail.change === 'shared'));

  // A token made for less shares nothing. And the team's end leaves the session its owner's.
  pg.sql(`insert into auth.sessions values ('00000000-0000-0000-0000-00000000007e', '${id('dan')}'); insert into public.sf_tokens (owner_id, name, token_hash, refresh_token, session_id, scope) select '${id('dan')}', 'less', 'less', 'r', '00000000-0000-0000-0000-00000000007e', '{"actions":["sf:*"],"projects":["pay"]}'`);
  assert.match(pg.tryAs(id('dan'), `select public.sf_permission_session('single', 'dan-side', '${machine('dan')}')`, { session_id: '00000000-0000-0000-0000-00000000007e' }).error ?? '', /token may not share/);
  pg.sql(`delete from public.sf_tokens where name = 'less'`);
  t.remove();
  assert.equal(pg.sql(`select (select count(*) from public.sf_shares) || ':' || (select count(*) from public.sf_sessions where team_id is not null)`), '0:0');
});

test('a role that denies is no way around the rules: nobody puts on, takes off or writes one beyond what they hold', { skip }, () => {
  const t = team('deny', ['ben', 'carol', 'dan']);
  t.grant('alice', 'ben', 'Admin');
  // Nobody is locked out of the team's rules by one, and none takes away what its writer hasn't got.
  assert.match(t.roleError('ben', { Role: 'freeze', Statement: [{ Effect: 'Deny', Action: 'sf:*' }] }), /can't deny sf:ManagePolicies/);
  assert.match(t.roleError('ben', { Role: 'unpaid', Statement: [{ Effect: 'Deny', Action: 'sf:ManageBilling' }] }), /actions you don't have/);
  assert.deepEqual(t.role('ben', { Role: 'no-read', Statement: [{ Effect: 'Deny', Action: 'sf:ReadSession' }] }), { role: 'no-read', actions: [], denies: ['sf:ReadSession'] });
  // Carol runs one group. She puts no denying role on Dan for the team, and doesn't take off the one Ben put on.
  t.group('ben', 'desk', { add_members: [email('dan')] });
  t.grant('ben', 'carol', 'GroupAdmin', 'group:desk');
  assert.match(t.grant('carol', 'dan', 'no-read').error, /actions you don't hold/);
  assert.ok(t.grant('ben', 'dan', 'no-read', 'project:pay').granted);
  assert.match(t.grant('carol', 'dan', 'no-read', 'project:pay', { undo: true }).error, /actions you don't hold/);
  // The base role only gives, however the Deny would get into it.
  assert.match(rpcError('ben', 'sf_permission_team', { team_name: 'deny', base: 'no-read' }), /the base role only gives/);
  t.role('ben', { Role: 'plain', Actions: ['sf:ListSessions'] });
  t.role('ben', { Role: 'under', Actions: ['sf:ListMachines'] });
  t.role('ben', { Role: 'plain', Extends: ['under'], Actions: ['sf:ListSessions'] });
  assert.equal(rpc('ben', 'sf_permission_team', { team_name: 'deny', base: 'plain' }).team, 'deny');
  for (const Role of ['plain', 'under']) assert.match(t.roleError('ben', { Role, Statement: [{ Effect: 'Deny', Action: 'sf:ReadSession' }] }), /every member has/, Role);
  for (const p of ['alice', 'ben'] as Who[]) assert.equal(t.may(p, 'sf:ManagePolicies'), 'ALLOW', p);
  // An Admin can't take the team from its Owner with one.
  t.role('ben', { Role: 'gag', Statement: [{ Effect: 'Deny', Action: 'sf:ManageMembers' }] });
  assert.ok(t.grant('ben', 'alice', 'gag').granted);
  assert.ok(t.grant('ben', 'dan', 'gag').granted);
  assert.deepEqual([t.may('alice', 'sf:ManageMembers'), t.may('dan', 'sf:ManageMembers')], ['ALLOW', 'DENY']);
  t.remove();
});

test('what ends can\'t be handed on without an end', { skip }, () => {
  const t = team('ends', ['ben', 'hal']);
  t.grant('alice', 'hal', 'Admin', 'team', { until: ahead(1) });
  assert.match(t.grant('hal', 'ben', 'Admin').error, /only until \d{4}-.*Z; add --until/);
  assert.equal(pg.sql(`select decision || ' ' || (detail ->> 'why') from public.sf_audit order by id desc limit 1`), 'DENY outlasts');
  assert.match(t.grant('hal', 'ben', 'Admin', 'team', { until: ahead(2) }).error, /only until/);
  assert.ok(t.grant('hal', 'ben', 'Viewer', 'project:pay', { until: ahead(0.5) }).granted);
  // Nor through what has no end of its own: a role, the base role, or a group that is granted for good.
  assert.match(t.roleError('hal', { Role: 'mine', Actions: ['sf:ReadSession'] }), /only until .*no end/);
  assert.match(rpc('hal', 'sf_permission_team', { team_name: 'ends', base: 'Member' }).error, /only until .*no end/);
  t.group('alice', 'admins');
  t.grant('alice', 'group:admins', 'Admin');
  assert.match(t.group('hal', 'admins', { add_members: [email('ben')] }).error, /for longer/);
  // Taking back needs no end.
  assert.ok(t.grant('hal', 'ben', 'Viewer', 'project:pay', { undo: true }).revoked);
  t.remove();
});

test('who only manages members gives nobody a group\'s sessions, themself least of all', { skip }, () => {
  const t = team('people', ['carol', 'fay']);
  t.role('alice', { Role: 'people-only', Actions: ['sf:ManageMembers', 'sf:ReadPermissions'] });
  t.grant('alice', 'fay', 'people-only');
  t.group('alice', 'backend');
  t.grant('alice', 'group:backend', 'Member', 'project:pay');
  assert.match(t.group('fay', 'backend', { add_members: [email('fay')] }).error, /not your own groups/);
  assert.match(t.group('fay', 'backend', { add_members: [email('carol')] }).error, /granted more than you hold/);
  assert.match(t.group('fay', 'under', { parent: 'backend', add_members: [email('carol')] }).error, /granted more than you hold/);
  assert.equal(pg.sql(`select count(*) from public.sf_group_members`), '0');
  assert.equal(t.group('fay', 'lunch', { add_members: [email('carol')] }).group, 'lunch');
  t.remove();
});

test('a second factor is asked for removing the team too', { skip }, () => {
  const t = team('mfa', []);
  rpc('alice', 'sf_permission_team', { team_name: 'mfa', mfa: true }, { aal: 'aal2' });
  assert.match(t.remove().error, /RequireMFA/);
  assert.equal(pg.sql(`select count(*) from public.sf_teams where name = 'mfa'`), '1');
  assert.equal(rpc('alice', 'sf_permission_team_rm', { team_name: 'mfa' }, { aal: 'aal2' }).removed, 'mfa');
});

test('a deleted account leaves no grants behind, and no team without an Owner', { skip }, () => {
  const [ivy, joy] = ['00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000a2'];
  const signUp = (uid: string, address: string) => pg.sql(`insert into public.sf_allowed_emails (email) values ('${address}') on conflict do nothing; insert into auth.users (id, email) values ('${uid}', '${address}');
    insert into public.sf_machines (id, owner_id, name, platform) values ('${uid}', '${uid}', 'm-${uid.slice(-2)}', 'darwin');`);
  const as = (uid: string, call: string) => JSON.parse(pg.as(uid, `select to_jsonb(public.${call})::text;`));
  signUp(ivy, 'ivy@example.test');
  signUp(joy, 'joy@example.test');
  const t = team('gone', []);
  const join = (uid: string, address: string) => {
    rpc('alice', 'sf_permission_member', { team_name: 'gone', who: address });
    as(uid, `sf_permission_member('gone', 'me', '${uid}')`);
  };
  join(ivy, 'ivy@example.test');
  t.grant('alice', 'ivy@example.test', 'Admin');
  const bindings = () => pg.sql(`select count(*) from public.sf_bindings where principal = 'user:ivy@example.test'`);
  assert.equal(bindings(), '1');
  pg.sql(`delete from auth.users where id = '${ivy}'`);
  assert.equal(bindings(), '0');
  // Whoever has the address next starts with nothing.
  signUp(ivy, 'ivy@example.test');
  join(ivy, 'ivy@example.test');
  assert.equal(as(ivy, `sf_permission_check('sf:ManagePolicies', 'sfn:gone:team')`).decision, 'DENY');

  // Joy's team has Ivy in it: Joy's account stays until someone else is Owner. Alone in one, the team goes with her.
  as(joy, `sf_permission_team('joys', '${joy}', 'none')`);
  as(joy, `sf_permission_member('joys', 'ivy@example.test', '${joy}')`);
  as(ivy, `sf_permission_member('joys', 'me', '${ivy}')`);
  as(joy, `sf_permission_team('joys-own', '${joy}', 'none')`);
  assert.throws(() => pg.sql(`delete from auth.users where id = '${joy}'`), /joy@example.test is the last Owner of joys; make someone else Owner first, or remove the team/);
  as(joy, `sf_permission_grant('joys', 'ivy@example.test', 'Owner', 'team', '${joy}')`);
  pg.sql(`delete from auth.users where id = '${joy}'`);
  assert.equal(pg.sql(`select string_agg(name, ' ' order by name) from public.sf_teams`), 'gone joys');
  as(ivy, `sf_permission_team_rm('joys', '${ivy}')`);
  t.remove();
  pg.sql(`delete from auth.users where id = '${ivy}'; delete from public.sf_allowed_emails where email in ('ivy@example.test', 'joy@example.test');`);
});

test('a rule that names someone keeps naming them after they change their address', { skip }, () => {
  const t = team('names', ['ben', 'hal']);
  pg.as(id('ben'), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('ben-pay', '${machine('ben')}', 'claude', 'd', 'n', 'p1.{"cwd":"/x/quarry"}', now());`);
  t.grant('alice', 'hal', 'Admin', 'team', { until: ahead(1) });
  t.policy({ Policy: 'not-hal', Statement: [{ Effect: 'Deny', Action: 'sf:ReadSession', Condition: { StringEquals: { 'sf:Principal': email('hal') } } }] });
  t.policy({ Policy: 'not-bens', Statement: [{ Effect: 'Deny', Action: 'sf:ReadTranscript', Condition: { StringEquals: { 'sf:Owner': email('ben') } } }] });
  pg.sql(`update auth.users set email = 'moved-' || email where id in ('${id('hal')}', '${id('ben')}')`);
  try {
    assert.equal(t.may('hal', 'sf:ReadSession', 'session/ben-pay'), 'DENY');
    assert.equal(t.may('alice', 'sf:ReadTranscript', 'session/ben-pay'), 'DENY');
    assert.deepEqual(sees('hal', `select session_id from public.sf_messages where session_id = 'ben-pay'`), []);
    // Still his own access, under either address, and still his to leave.
    assert.match(t.grant('hal', 'hal', 'Admin').error, /own access/);
    assert.equal(rpc('hal', 'sf_permission_check', { act: 'sf:ReadSession', res: 'sfn:names:session/ben-pay', as_email: email('hal') }).decision, 'DENY');
    assert.equal(rpc('hal', 'sf_permission_member_rm', { team_name: 'names', who: 'me' }).removed, email('hal'));
    assert.equal(pg.sql(`select count(*) from public.sf_bindings where principal = 'user:${email('hal')}'`), '0');
  } finally {
    pg.sql(`update auth.users set email = replace(email, 'moved-', '') where email like 'moved-%'; delete from public.sf_sessions where id = 'ben-pay';`);
  }
  t.remove();
});

test('who may not read the permissions sees their own part of them', { skip }, () => {
  const t = team('quiet', ['ben', 'carol', 'dan', 'fay']);
  const add = (p: Who, sid: string, cwd: string) => pg.as(id(p), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('${sid}', '${machine(p)}', 'claude', 'd', 'n', 'p1.{"cwd":"${cwd}"}', now());`);
  rpc('alice', 'sf_permission_project', { team_name: 'quiet', project_name: 'web', repos: ['webbing'] });
  add('carol', 'q-pay', '/x/quarry');
  add('dan', 'q-web', '/x/webbing');
  t.role('alice', { Role: 'seen', Actions: ['sf:ListSessions'] });
  t.role('alice', { Role: 'mine', Extends: ['seen'], Actions: ['sf:ReadSession'] });
  t.role('alice', { Role: 'others', Actions: ['sf:ReadAudit'] });
  t.policy({ Policy: 'rule', Statement: [{ Effect: 'Deny', Action: 'sf:ReadTranscript' }] });
  t.grant('alice', 'ben', 'others');
  t.grant('alice', 'fay', 'mine', 'project:pay');
  const names = (p: Who) => Object.values(JSON.parse(pg.as(id(p), 'select public.sf_directory()')).people).sort();
  // Fay sees one project: herself and whose sessions are in it, not who else is in the team.
  assert.deepEqual(names('fay'), [email('carol'), email('fay')]);
  const custom = (ls: any) => ls.roles.filter((r: any) => !r.builtin).map((r: any) => r.name).sort();
  const hers = t.ls('fay');
  assert.deepEqual([hers.full, hers.members, hers.groups, hers.policies], [false, null, null, null]);
  assert.deepEqual(custom(hers), ['mine', 'seen']);
  assert.deepEqual(hers.grants.map((g: any) => [g.who, g.role]), [[`user:${email('fay')}`, 'mine']]);
  assert.deepEqual(hers.projects.map((p: any) => [p.name, p.sessions]), [['pay', 1], ['web', 0]]);
  // Alice reads it whole.
  assert.deepEqual(names('alice'), ['alice', 'ben', 'carol', 'dan', 'fay'].map((p) => email(p as Who)));
  const all = t.ls('alice');
  assert.deepEqual([all.full, all.members.length, all.policies.length, custom(all)], [true, 5, 1, ['mine', 'others', 'seen']]);
  assert.deepEqual(all.projects.map((p: any) => [p.name, p.sessions]), [['pay', 1], ['web', 1]]);
  pg.sql(`delete from public.sf_sessions where id like 'q-%'`);
  t.remove();
});

test('every action a role can give is asked for somewhere', { skip }, () => {
  const sql = ['schema.sql', 'functions/sf-api/index.ts'].map((f) => readFileSync(new URL(`../../../providers/supabase/${f}`, import.meta.url), 'utf8')).join('\n')
    .replace(/create or replace function public\.(sf_actions|sf_builtin_roles)\b[\s\S]*?\$\$;/g, '');
  for (const action of JSON.parse(pg.sql(`select to_json(public.sf_actions())`))) assert.match(sql, new RegExp(`'${action}'`), action);
});

test('a machine shows with the sessions its grant covers', { skip }, () => {
  const t = team('boxes', ['carol', 'dan', 'fay']);
  rpc('alice', 'sf_permission_project', { team_name: 'boxes', project_name: 'web', repos: ['webbing'] });
  for (const [p, dir] of [['carol', 'quarry'], ['dan', 'webbing']] as [Who, string][]) {
    pg.as(id(p), `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('b-${p}', '${machine(p)}', 'claude', 'd', 'n', 'p1.{"cwd":"/x/${dir}"}', now());`);
  }
  t.role('alice', { Role: 'lists', Actions: ['sf:ListSessions'] });
  t.role('alice', { Role: 'boxes', Statement: [{ Effect: 'Allow', Action: 'sf:ListMachines', Condition: { StringEquals: { 'sf:Agent': 'claude' } } }] });
  t.grant('alice', 'fay', 'lists');
  const machines = () => sees('fay', `select name from public.sf_machines where owner_id <> '${id('fay')}' order by 1`);
  assert.deepEqual(machines(), []);
  t.grant('alice', 'fay', 'boxes', 'project:pay');
  assert.deepEqual(machines(), ['carol-laptop']);
  pg.sql(`delete from public.sf_sessions where id like 'b-%'`);
  t.remove();
});

test('team reads cost what the caller\'s teams hold, and a rule is asked once for sessions alike', { skip }, () => {
  const t = team('large', ['carol', 'fay']);
  pg.sql(`insert into public.sf_sessions (id, owner_id, machine_id, agent, account, native_id, meta, updated_at)
      select 'large-' || g, '${id('carol')}', '${machine('carol')}', 'claude', 'd', g, 'p1.{"cwd":"/x/quarry' || g % 3 || '"}', now() from generate_series(1, 2000) g;
    analyze public.sf_sessions;`);
  t.grant('alice', 'fay', 'Viewer');
  t.policy({ Policy: 'folder', Statement: [{ Effect: 'Deny', Action: 'sf:ListSessions', Condition: { StringLike: { 'sf:Repo': 'quarry0' } } }] });
  /** What one read of a person's list did: rows it gave, session rows it touched, conditions it judged. */
  const cost = (p: Who) => pg.sql(`set track_functions = 'all'; begin; set local role authenticated; set local enable_seqscan = off;
    select set_config('request.jwt.claim.sub', '${id(p)}', true), set_config('request.jwt.claims', '{"sub":"${id(p)}","session_id":"${id(p)}"}', true) \\g /dev/null
    select count(*) from public.sf_team_sessions('sf:ListSessions'); reset role;
    select coalesce(sum(seq_tup_read + coalesce(idx_tup_fetch, 0)), 0) from pg_stat_xact_user_tables where relname = 'sf_sessions';
    select coalesce(sum(calls), 0) from pg_stat_xact_user_functions where funcname = 'sf_cond'; commit;`).split('\n').map(Number);
  const [given, touched, judged] = cost('fay');
  assert.equal(given, 2000 - 666);
  assert.ok(touched <= 2100, `${touched} rows`);
  assert.ok(judged <= 3, `${judged} conditions, for 3 folders`);
  assert.deepEqual(cost('solo'), [0, 0, 0], 'someone in no team reads nothing of anyone\'s');

  // A change that moves them all tells each channel once.
  pg.sql(`create table realtime.sent (topic text);
    create or replace function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language sql as $$ insert into realtime.sent values (topic) $$;`);
  const sent = () => pg.sql(`select string_agg(split_part(topic, ':', 1), ' ' order by split_part(topic, ':', 1)) from realtime.sent; delete from realtime.sent;`);
  try {
    assert.equal(rpc('alice', 'sf_permission_project', { team_name: 'large', project_name: 'pay', repos: ['nowhere'] }).sessions, 0);
    assert.equal(sent(), 'app');
    assert.equal(rpc('alice', 'sf_permission_project', { team_name: 'large', project_name: 'pay', repos: ['quarry*'] }).sessions, 2000);
    assert.equal(sent(), 'app app-team');
    // One a person writes for themself in a team they aren't in reaches nobody there, and doesn't stay.
    const teamId = pg.sql(`select id from public.sf_teams where name = 'large'`);
    sent();
    pg.as(id('solo'), `update public.sf_sessions set team_id = '${teamId}', project = 'pay' where id = 'solo-1';`);
    assert.doesNotMatch(sent(), /app-team/);
    assert.equal(pg.sql(`select team_id is null and project is null from public.sf_sessions where id = 'solo-1'`), 't');
  } finally {
    pg.sql(`create or replace function realtime.send(payload jsonb, event text, topic text, private boolean) returns void language sql as $$ select $$; drop table realtime.sent;`);
  }
  pg.sql(`delete from public.sf_sessions where id like 'large-%'`);
  t.remove();
});

test('an invite lets its address sign up while it is open, and no longer', { skip }, () => {
  const t = team('invite', []);
  const address = 'late@example.test';
  const signUp = () => pg.sql(`begin; insert into auth.users (id, email) values (gen_random_uuid(), '${address}'); rollback;`);
  rpc('alice', 'sf_permission_member', { team_name: 'invite', who: address });
  signUp();
  pg.sql(`update public.sf_members set invited_at = now() - interval '8 days' where email = '${address}'`);
  assert.throws(signUp, /sign-up is closed/);
  rpc('alice', 'sf_permission_member', { team_name: 'invite', who: address });
  signUp();
  t.remove();
  assert.throws(signUp, /sign-up is closed/);
});

test('a rule by address names who may come in, since the API and the web app come from their own', { skip }, () => {
  const t = team('office', []);
  const st = (Effect: string, op: string, value = '10.0.0.0/8') => ({ Statement: [{ Effect, Action: 'sf:ReadSession', Condition: { [op]: { 'sf:SourceIp': value } } }] });
  assert.match(rpcError('alice', 'sf_permission_policy', { team_name: 'office', doc: { Policy: 'p', ...st('Deny', 'IpAddress') } }), /Name the addresses you trust instead: Deny with NotIpAddress/);
  assert.match(t.roleError('alice', { Role: 'r', ...st('Allow', 'NotIpAddress') }), /Allow with IpAddress/);
  assert.match(t.roleError('alice', { Role: 'r', ...st('Allow', 'StringNotLike', '10.*') }), /would not hold/);
  assert.deepEqual(t.policy({ Policy: 'p', ...st('Deny', 'NotIpAddress') }).denies, ['sf:ReadSession']);
  assert.equal(t.role('alice', { Role: 'r', ...st('Allow', 'IpAddress') }).role, 'r');
  t.remove();
});

test('the API\'s roles hold the table rights their policies are for, and no others', { skip }, () => {
  const rights = JSON.parse(pg.sql(`select json_object_agg(r || ' ' || relname, p) from (
    select r, c.relname, array_agg(p order by p) as p from pg_class c, unnest(array['anon', 'authenticated']) r, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and has_table_privilege(r, c.oid, p) group by 1, 2) x`));
  const policies = JSON.parse(pg.sql(`select json_object_agg('authenticated ' || tablename, p) from (
    select tablename, array_agg(distinct cmd order by cmd) as p from pg_policies where schemaname = 'public' and permissive = 'PERMISSIVE' group by 1) x`));
  policies['authenticated sf_tokens'] = ['DELETE']; // and some of its columns to read
  assert.deepEqual(rights, policies);
  assert.equal(pg.sql(`select count(*) from pg_class c, unnest(array['anon', 'authenticated']) r where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' and has_sequence_privilege(r, c.oid, 'USAGE, SELECT, UPDATE')`), '0');
});

test('sf_save: chats and cloud sessions become sessions of their own, once, and only the caller\'s', { skip }, () => {
  const save = (p: Who, { events, ...args }: Record<string, unknown>) =>
    JSON.parse(pg.as(id(p), `select public.sf_save(events => '${JSON.stringify(events)}', ${Object.entries(args).map(([k, v]) => `${k} => '${v}'`).join(', ')});`));
  const rows = (sid: string) => pg.sql(`select seq || ' ' || (public.sf_json(body) ->> 'text') from public.sf_messages where session_id = '${sid}' order by seq`).split('\n');
  const steps = (sid: string) => pg.sql(`select turn || ' ' || (public.sf_json(body) -> 0 ->> 'kind') from public.sf_steps where session_id = '${sid}' order by seq`).split('\n').filter(Boolean);
  const said = (...t: string[]) => t.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text }));

  // A chat, in two calls that overlap; the same call again changes nothing.
  const one = save('hal', { source: 'chat', events: said('plan a trip', 'where to?', 'Rome'), title: 'Trip' });
  assert.deepEqual([one.title, one.added], ['Trip', 3]);
  assert.deepEqual([save('hal', { source: 'chat', session: one.id, events: said('Rome', 'nice') }).added, save('hal', { source: 'chat', session: one.id, events: said('Rome', 'nice') }).added], [1, 0]);
  assert.deepEqual(rows(one.id), ['2 plan a trip', '3 where to?', '4 Rome', '5 nice']);
  assert.deepEqual(sees('hal', `select account || ' ' || agent || ' ' || line_count from public.sf_sessions where id = '${one.id}'`), ['chat claude 4']);
  assert.equal(pg.sql(`select count(*) from public.sf_machines where owner_id = '${id('hal')}' and platform = 'web'`), '1');

  // Two replies in a row are one turn, and what the saved text reads differently is still the same text.
  const again = [{ role: 'user', text: 'a \\\\u0000 b' }, { role: 'assistant', text: 'one' }, { role: 'assistant', text: 'two' }];
  const twice = save('hal', { source: 'chat', events: again });
  assert.equal(save('hal', { source: 'chat', session: twice.id, events: [...again, { role: 'user', text: 'more' }] }).added, 1);
  assert.equal(rows(twice.id).length, 3);

  // A cloud session, by its telemetry: only what is newer goes in, and the last reply of a turn is its answer.
  const at = (s: number) => `2026-12-22T10:00:0${s}Z`;
  const batch = [{ role: 'user', text: 'fix it', ts: at(1) }, { role: 'assistant', text: 'looking', ts: at(2) }, { step: { kind: 'tool_call', id: 't', name: 'shell', input: { command: 'ls' } }, ts: at(3) }, { role: 'assistant', text: 'fixed', ts: at(4) }];
  const cloud = save('hal', { source: 'cloud', native: 'cse_1', events: batch.slice(0, 2) });
  assert.equal(save('hal', { source: 'cloud', native: 'cse_1', events: batch }).added, 2);
  assert.equal(save('hal', { source: 'cloud', native: 'cse_1', events: batch }).added, 0);
  assert.deepEqual(rows(cloud.id), ['2 fix it', '3 fixed']);
  assert.deepEqual(steps(cloud.id), ['1 message', '1 tool_call', '1 message']);
  assert.equal(pg.sql(`select public.sf_title(meta) from public.sf_sessions where id = '${cloud.id}'`), 'fix it');

  // An event dated no real time, or one still to come, is left out: stored, it would keep the session first in
  // every list and closed to everything after it. Called here as anyone signed in can call it, around sf-api.
  const day = pg.sql(`select to_char(now() + interval '1 day', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`);
  const dated = [{ role: 'user', text: 'never', ts: 'infinity' }, { role: 'user', text: 'long ago', ts: '-infinity' }, { role: 'user', text: 'tomorrow', ts: day },
    { role: 'user', text: 'one day', ts: '9999-12-31T23:59:59Z' }, { role: 'user', text: 'real', ts: at(5) }];
  const timed = save('hal', { source: 'cloud', native: 'cse_2', events: dated });
  assert.equal(timed.added, 1);
  assert.deepEqual(rows(timed.id), ['2 real']);
  assert.equal(pg.sql(`select (updated_at = '${at(5)}' and created_at = '${at(5)}')::text from public.sf_sessions where id = '${timed.id}'`), 'true');
  assert.equal(save('hal', { source: 'cloud', native: 'cse_2', events: [{ role: 'assistant', text: 'later', ts: at(6) }] }).added, 1, 'it still takes what comes after');
  for (const source of ['chat', 'cloud']) {
    const none = save('hal', { source, native: `none-${source}`, events: dated.slice(0, 4) });
    assert.deepEqual(none, { added: 0 }, 'nothing real in it: no session is made');
  }
  assert.equal(pg.sql(`select count(*) from public.sf_sessions where owner_id = '${id('hal')}' and (not isfinite(updated_at) or updated_at > now())`), '0');

  // Nobody else's, and nothing after it was removed.
  assert.match(save('gus', { source: 'chat', session: one.id, events: said('x') }).error, /No saved chat/);
  assert.match(save('carol', { source: 'chat', session: 'carol-pay', events: said('x') }).error, /No saved chat/, 'not a session a machine uploads');
  pg.as(id('hal'), `update public.sf_sessions set deleted_at = now() where id = '${cloud.id}'`);
  assert.match(save('hal', { source: 'cloud', native: 'cse_1', events: [{ role: 'user', text: 'more', ts: at(9) }] }).error, /removed/);
  assert.match(pg.tryAs(id('hal'), `select public.sf_save('other', '[]')`).error ?? '', /sf_invalid/);
  // More than a call takes is refused whole: added one at a time, it would run to the time limit.
  const many = (n: number) => pg.tryAs(id('hal'), `select public.sf_save('chat', (select jsonb_agg(jsonb_build_object('role', 'user', 'text', 'm' || g)) from generate_series(1, ${n}) g)) ->> 'id'`);
  assert.match(many(2001).error ?? '', /sf_invalid: a save takes at most 2000 events/);
  const most = many(2000).out;
  assert.equal(pg.sql(`select count(*) from public.sf_messages where session_id = '${most}'`), '2000');
  pg.sql(`delete from public.sf_sessions where id = '${most}'`);
});

test('a token that may only save reads nothing, and one that may only read saves nothing', { skip }, () => {
  const as = (n: number, action: string, q: string) => {
    const session = `00000000-0000-4000-8000-00000000000${n}`;
    pg.sql(`insert into auth.sessions (id, user_id) values ('${session}', '${id('hal')}') on conflict do nothing;
      insert into public.sf_tokens (id, owner_id, name, token_hash, refresh_token, session_id, scope) values (gen_random_uuid(), '${id('hal')}', 'save-${n}', 'save-${n}', 'r', '${session}', '{"actions": ["${action}"]}') on conflict (token_hash) do nothing`);
    return pg.as(id('hal'), q, { session_id: session });
  };
  const add = `select public.sf_save('chat', '[{"role": "user", "text": "hello"}]')`;
  assert.equal(JSON.parse(as(1, 'sf:SaveSession', add)).added, 1);
  for (const t of ['sf_sessions', 'sf_messages', 'sf_steps', 'sf_chunks', 'sf_machines', 'sf_skills', 'sf_skill_versions']) assert.equal(as(1, 'sf:SaveSession', `select count(*) from public.${t}`), '0', t);
  assert.match(JSON.parse(as(2, 'sf:ListSessions', add)).error, /may not save/);

  // Machines, saved skills and saving are in no project: a scope reaches them only by naming the action.
  pg.sql(`insert into public.sf_skills (owner_id, name, body, machine_id) values ('${id('hal')}', 'prod-deploy', 'steps', '${machine('hal')}') on conflict do nothing`);
  const scoped = (n: number, scope: object, q: string) => {
    const session = `00000000-0000-4000-8000-00000000001${n}`;
    pg.sql(`insert into auth.sessions (id, user_id) values ('${session}', '${id('hal')}') on conflict do nothing;
      insert into public.sf_tokens (id, owner_id, name, token_hash, refresh_token, session_id, scope) values (gen_random_uuid(), '${id('hal')}', 'scoped-${n}', 'scoped-${n}', 'r', '${session}', ${lit(JSON.stringify(scope))}) on conflict (token_hash) do nothing`);
    return pg.as(id('hal'), q, { session_id: session });
  };
  const reads = (n: number, scope: object) => ['sf_machines', 'sf_skills', 'sf_skill_versions'].map((t) => scoped(n, scope, `select count(*) > 0 from public.${t}`)).join('');
  pg.sql(`insert into public.sf_skill_versions (owner_id, name, version, body, updated_at) values ('${id('hal')}', 'prod-deploy', 0, 'older', now()) on conflict do nothing`);
  assert.equal(pg.as(id('hal'), `select (select count(*) > 0 from public.sf_machines)::text || (select count(*) > 0 from public.sf_skills) || (select count(*) > 0 from public.sf_skill_versions)`), 'truetruetrue', 'signed in on a machine: all of them');
  assert.equal(reads(1, { projects: ['payments'] }), 'fff', 'a token for one project');
  assert.match(JSON.parse(scoped(1, { projects: ['payments'] }, add)).error, /may not save/);
  assert.equal(reads(2, { actions: ['sf:ListSessions', 'sf:ReadSession'] }), 'fff', 'listing sessions is not listing machines');
  assert.equal(reads(3, { projects: ['payments'], actions: ['sf:ListMachines'] }), 'tff');
  assert.equal(reads(4, { actions: ['sf:ReadSkill'] }), 'ftt');
  assert.equal(reads(5, { actions: ['sf:*'] }), 'ttt');
  assert.equal(JSON.parse(scoped(6, { projects: ['payments'], actions: ['sf:SaveSession'] }, add)).added, 1);
});

test('sf_count_call counts each person apart, starts again each minute, and nobody reads or resets it', { skip }, () => {
  const count = (p: Who) => pg.as(id(p), 'select public.sf_count_call();');
  assert.deepEqual([count('gus'), count('gus'), count('hal')], ['1', '2', '1']);
  pg.sql(`update public.sf_calls set minute = minute - interval '1 minute'`);
  assert.equal(count('gus'), '1');
  assert.match(pg.tryAs(id('gus'), 'select * from public.sf_calls;').error ?? '', /permission denied/);
  assert.match(pg.tryAs(id('gus'), 'delete from public.sf_calls;').error ?? '', /permission denied/);
});

test('what a person can read of others, they still cannot write into, and nobody makes a path out of a name', { skip }, () => {
  const no = (p: Who, q: string, why = /row-level security/) => assert.match(pg.tryAs(id(p), q).error ?? 'it was allowed', why, q);
  rpc('hal', 'sf_permission_team', { team_name: 'walls' });
  rpc('hal', 'sf_permission_project', { team_name: 'walls', project_name: 'wall', repos: ['wall'] });
  rpc('hal', 'sf_permission_member', { team_name: 'walls', who: email('carol') });
  rpc('carol', 'sf_permission_member', { team_name: 'walls', who: 'me' });
  const add = (p: Who, sid: string) => `insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('${sid}', '${machine(p)}', 'claude', 'd', 'n', 'p1.{"cwd":"/x/wall"}', now());`;
  pg.as(id('hal'), add('hal', 'hal-wall'));
  assert.deepEqual(sees('carol', `select id from public.sf_sessions where id = 'hal-wall'`), ['hal-wall'], 'carol reads it');
  no('carol', `insert into public.sf_messages (session_id, seq, body) values ('hal-wall', 0, 'p1.{}');`);
  no('carol', `insert into public.sf_steps (session_id, seq, turn, body) values ('hal-wall', 0, 0, 'p1.[]');`);
  const file = (p: Who, name: string) => `insert into public.sf_files (id, session_id, machine_id, path, name) values ('w-${p}', 'hal-wall', '${machine(p)}', 'a.md', '${name}');`;
  no('carol', file('carol', 'x'));
  no('hal', file('hal', '../../x'), /sf_files_name_safe/);
  no('hal', add('hal', 'a/../../b'), /sf_sessions_id_safe/);
  no('hal', add('hal', '..'), /sf_sessions_id_safe/);
  pg.as(id('hal'), `${file('hal', 'abc123')} insert into public.sf_messages (session_id, seq, body) values ('hal-wall', 0, 'p1.{}');`);
  no('carol', `insert into public.sf_chunks (session_id, seq, part) values ('hal-wall', 0, 5);`, /permission denied/);
  // Commands and live events go to your own machines, and copies to people in your teams.
  no('carol', `insert into public.sf_commands (id, target_machine, sender_machine, body, sig) values (gen_random_uuid(), '${machine('hal')}', '${machine('carol')}', 'x', 'y');`);
  pg.as(id('carol'), `insert into public.sf_commands (id, target_machine, sender_machine, body, sig) values (gen_random_uuid(), '${machine('carol')}', '${machine('carol')}', 'x', 'y');`);
  const live = (to: Who) => `insert into public.sf_live (id, session_id, machine_id, body, sig, reader) values (gen_random_uuid(), 's', '${machine('carol')}', 'x', 'y', '${id(to)}');`;
  no('carol', live('solo'));
  pg.as(id('carol'), live('hal'));
  // Nor by changing one of her own.
  no('carol', `update public.sf_live set reader = '${id('solo')}';`, /permission denied/);
  // A copy is of a session of her own: not of Hal's, which she can read, nor of Solo's, which she can't even list.
  // Of one with no row yet (above) the database can't say whose it will be; the reader's sf takes copies only from
  // the machine a session is on (rows in cli/src/remote/client.ts).
  const copy = (of: string) => `insert into public.sf_live (id, session_id, machine_id, body, sig, reader, reader_machine) values (gen_random_uuid(), '${of}', '${machine('carol')}', 'x', 'y', '${id('hal')}', '${machine('hal')}');`;
  assert.deepEqual(sees('carol', `select id from public.sf_sessions where id in ('hal-wall', 'solo-1')`), ['hal-wall']);
  assert.equal(pg.sql(`select owner_id from public.sf_sessions where id = 'solo-1'`), id('solo'));
  no('carol', copy('hal-wall'));
  no('carol', copy('solo-1'));
  pg.as(id('carol'), copy('carol-pay'));
});

test('the address a policy sees is the one Cloudflare saw, not one the caller wrote', { skip }, () => {
  const ip = (h: object) => pg.sql(`select set_config('request.headers', '${JSON.stringify(h)}', false) \\g /dev/null\nselect public.sf_request_context('${id('solo')}', null) ->> 'sf:SourceIp';`);
  assert.equal(ip({ 'x-forwarded-for': '10.0.0.1, 203.0.113.9', 'cf-connecting-ip': '203.0.113.9' }), '203.0.113.9');
  assert.equal(ip({ 'x-forwarded-for': '198.51.100.7' }), '198.51.100.7');
  assert.equal(ip({}), '');
});

test('search ids and ranks are only of sessions the caller can read', { skip }, () => {
  const hits = (p: Who) => sees(p, `select distinct session_id from public.sf_search_hits(websearch_to_tsquery('english', 'refund')) order by 1`);
  assert.deepEqual(hits('solo'), ['solo-1']);
  for (const p of people) {
    const readable = new Set(sees(p, 'select id from public.sf_sessions'));
    assert.ok(hits(p).every((s) => readable.has(s)), p);
  }
  assert.match(pg.sql(`set role anon; select has_function_privilege('anon', 'public.sf_search_hits(tsquery, ' || (select format_type(atttypid, null) from pg_attribute where attrelid = 'public.sf_messages'::regclass and attname = 'embedding') || ', text, text, uuid[])', 'execute')`), /f/);
});

test('a search reads the first 1,000 characters of a query and 16 words of them, however it is called', { skip }, () => {
  const as = (q: string) => pg.as(id('solo'), q).split('\n').filter(Boolean);
  const zulu = (from: number, to: number, by = ' ') => Array.from({ length: to - from + 1 }, (_, i) => `zulu${from + i}`).join(by);
  const say: Record<string, string> = { 'words-16': 'zulu16', 'words-17': 'zulu17', 'words-all': zulu(1, 16), 'words-url': "see http://x.example/a'b?c=d&e" };
  as(`insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at)
      select k, '${machine('solo')}', 'claude', 'default', k, 'p1.{}', now() from unnest(${lit(Object.keys(say))}) k;
    insert into public.sf_messages (session_id, seq, body)
      select k, 0, 'p1.' || jsonb_build_object('role', 'user', 'text', v)::text from unnest(${lit(Object.keys(say))}, ${lit(Object.values(say))}) x(k, v);`);
  try {
    const vector = lit(JSON.stringify(Array(384).fill(0.5)));
    const found = (text: string, vec = 'null') => as(`select session_id from public.sf_hybrid_search(${lit(text)}, ${vec}) where session_id like 'words-%' order by 1`);
    // With a vector any of the first 16 words may match; the 17th is not looked up.
    assert.deepEqual(found(zulu(1, 20), vector), ['words-16', 'words-all']);
    // Without one a query is read as typed while it has 16 words or fewer, and by all of its first 16 beyond that.
    assert.deepEqual(found('zulu16 or zulu17'), ['words-16', 'words-17', 'words-all']);
    assert.deepEqual(found(zulu(1, 16, ' or ')), ['words-16', 'words-all']);
    assert.deepEqual(found(zulu(1, 20, ' or ')), ['words-all']);
    assert.deepEqual(found(zulu(1, 20)), ['words-all']);
    // Only the first 1,000 characters count.
    assert.deepEqual(found('the '.repeat(200) + 'zulu17'), ['words-17']);
    assert.deepEqual(found('the '.repeat(250) + 'zulu17'), []);
    assert.deepEqual(found('zulu17 ' + 'word '.repeat(100_000), vector), ['words-17'], 'a very long query is as cheap as a short one');
    // A word keeps what is in it (quotes, operators) and is still one word.
    assert.deepEqual(found("http://x.example/a'b?c=d&e", vector), ['words-url']);
    for (const odd of ["it's \\ 'quoted' \"x\" a|b & !c <-> (d) :* e:A", "''", '\\', '!!! ((( |||', '']) {
      assert.deepEqual(found(odd, vector), [], odd);
      assert.deepEqual(found(odd), [], odd);
    }
    // sf_search_hits takes a query from anyone signed in, so it holds the same limit itself.
    const wide = (n: number) => pg.tryAs(id('solo'), `select count(*) from public.sf_search_hits(${lit(zulu(1, n, ' | '))}::tsquery)`);
    assert.equal(wide(16).error, undefined);
    assert.match(wide(17).error ?? '', /sf_invalid: a search takes at most 16 words/);
  } finally {
    pg.sql(`delete from public.sf_sessions where id like 'words-%'`);
  }
});

test('waiting messages are shared out over as many calls as they need, each to one of them', { skip }, () => {
  const sql = readFileSync(new URL('../../../providers/supabase/auto-embed.sql', import.meta.url), 'utf8').replace(/create extension .*;/g, '').replace('{{project_url}}', 'https://abc.supabase.co');
  pg.sql(`create schema net; create table net.sent (body jsonb);
    create function net.http_post(url text, body jsonb, headers jsonb, timeout_milliseconds integer) returns bigint language sql as $$ insert into net.sent values (body) returning 1::bigint $$;
    ${sql}`);
  const tick = () => {
    pg.sql('truncate net.sent; select sf_private.embed_tick();');
    return pg.sql(`select body from net.sent order by (body ->> 'auto')::int`).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  pg.sql(`update public.sf_messages set body = 'p1.' || jsonb_build_object('role', 'user', 'text', 'hi')::text where body like 'p1.%'; delete from public.sf_messages where embedding is not null;`);
  pg.sql(`insert into public.sf_messages (session_id, seq, owner_id, body) select 'solo-1', g, '${id('solo')}', 'p1.{"role":"user","text":"hi"}' from generate_series(100, 160) g`);
  const calls = tick();
  const waiting = Number(pg.sql(`select count(*) from public.sf_messages where embedding is null and body like 'p1.%'`));
  assert.equal(calls.length, Math.ceil(waiting / 10));
  const got = calls.flatMap((c) => pg.sql(`select session_id || ':' || seq from sf_private.embed e, public.sf_auto_unembedded(e.secret, ${c.auto}, ${c.of}, 100)`).split('\n').filter(Boolean));
  assert.equal(got.length, waiting);
  assert.equal(new Set(got).size, waiting);
  pg.sql(`insert into public.sf_messages (session_id, seq, owner_id, body) select 'solo-1', g, '${id('solo')}', 'p1.{"role":"user","text":"hi"}' from generate_series(1000, 2000) g`);
  assert.equal(tick().length, 20, 'never more than 20 a minute');
  pg.sql('delete from public.sf_messages');
  assert.equal(tick().length, 0, 'none when nothing waits');
});

test('sync replaces gaps, binds vectors to the text read and claims only an unchanged manifest', { skip }, () => {
  const as = (q: string) => pg.as(id('solo'), q);
  as(`insert into public.sf_sessions (id,machine_id,agent,account,native_id,meta,updated_at,chunks) values
    ('revision','${machine('solo')}','claude','work','rev','p1.{"local":true}',now(),'p1.["old"]')`);
  const messages = [2, 3, 4, 5].map((seq) => ({
    session_id: 'revision', seq, body: 'p1.' + JSON.stringify({ role: seq % 2 ? 'assistant' : 'user', text: 'old '.repeat(500) }),
  }));
  const replace = (items: typeof messages) => as(`select public.sf_replace_messages(array['revision'], ${lit(JSON.stringify(items))})`);
  replace(messages);
  const old = pg.sql("select md5(body) from public.sf_messages where session_id='revision' and seq=3");
  const store = (revision: string) => {
    const jobs = [0, 1].map((p) => ({ s: 'revision', q: 3, p, revision, e: Array(384).fill(1) }));
    return pg.sql(`select public.sf_set_embeddings(${lit(JSON.stringify(jobs))})`);
  };
  messages[1].body = messages[1].body.replace('old', 'new');
  replace([messages[1], messages[2]]);
  assert.equal(as("select array_agg(seq order by seq) from public.sf_messages where session_id='revision'"), '{3,4}');
  assert.equal(store(old), '0');
  assert.equal(store(pg.sql("select md5(body) from public.sf_messages where session_id='revision' and seq=3")), '2');
  const claim = `select public.sf_prune('revision','p1.["old"]',false)`;
  assert.equal(pg.as(id('fay'), claim), 'f');
  as(`update public.sf_sessions set meta='p1.{}' where id='revision'`);
  assert.equal(as(claim), 'f');
  as(`update public.sf_sessions set meta='p1.{"local":true}' where id='revision'`);
  assert.equal(as(claim), 't');
  assert.equal(as("select prune_chunks from public.sf_sessions where id='revision' and chunks is null"), 'p1.["old"]');
  assert.equal(as(`select public.sf_prune('revision','p1.["old"]',true)`), 't');
});

test('machine activity keeps namesakes separate and excludes the web and revoked machines', { skip }, () => {
  const activity = JSON.parse(pg.as(id('solo'), `
    savepoint namesakes;
    insert into public.sf_machines (id, name, platform)
      select gen_random_uuid(), 'namesake', p from unnest(array['darwin','linux','web','win32']) p;
    insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at)
      select 'activity-' || platform, id, 'codex', 'default', 'one', 'p1.{}', now()
      from public.sf_machines where name='namesake';
    update public.sf_machines set revoked_at=now() where name='namesake' and platform='win32';
    select jsonb_object_agg(platform, public.app_machine_activity() -> id::text)
      from public.sf_machines where name='namesake';
    rollback to namesakes;`));
  assert.equal(activity.darwin.count, 1);
  assert.equal(activity.linux.recent[0].id, 'activity-linux');
  assert.equal(activity.web, null);
  assert.equal(activity.win32, null);
});

test('sessions are grouped by Claude project or folder, each person\'s own alone', { skip }, () => {
  const sessions = [
    ['repo', '/home/me/code/api', 'p1.{}', 'idle', 9], ['tree', '/home/me/code/api/.claude/worktrees/fix-1', 'p1.{}', 'idle', 8], ['windows', 'C:\\\\code\\\\api\\\\', 'p1.{}', 'running', 1],
    ['other', '/home/me/code/web', 'p1.{}', 'error', 2], ['nowhere', null, 'p1.{}', 'idle', 3],
  ] as const;
  const save = (native: string, cloud: object) => `select public.sf_save('cloud', '[{"role": "user", "text": "hi", "ts": "2026-12-22T10:00:0${native.at(-1)}Z"}]', native => '${native}', cloud => '${JSON.stringify(cloud)}');`;
  const [all, one, none, page] = pg.as(id('solo'), `
    savepoint grouped;
    delete from public.sf_sessions where owner_id = '${id('solo')}';
    insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at, state, state_at) values
      ${sessions.map(([n, cwd, , state, min]) => `('in-${n}', '${machine('solo')}', 'codex', 'default', '${n}', 'p1.{${cwd ? `"cwd": "${cwd}"` : ''}}', now() - interval '${min} minutes', '${state}', now())`).join(',')};
    insert into public.sf_sessions (id, machine_id, agent, account, native_id, meta, updated_at) values ('in-chat', '${machine('solo')}', 'whatsapp', 'default', 'chat', 'p1.{"cwd": "/home/me/code/api"}', now());
    ${save('cse_1', { project: 'chan_1', projectName: 'Launch' })} ${save('cse_2', { project: 'chan_1' })} ${save('cse_1', { project: 'chan_1' })}
    select 'got ' || public.app_projects()::text; select 'got ' || public.app_projects('chan_1')::text; select 'got ' || public.app_projects('gone')::text;
    select 'got ' || (public.app_session(id) ->> 'session') from public.sf_sessions where native_id = 'cse_1';
    rollback to grouped;`).split('\n').filter((l) => l.startsWith('got ')).map((l) => JSON.parse(l.slice(4)));
  assert.deepEqual(all.projects.map((p: any) => [p.key, p.name, p.claude, p.sessions, p.waiting, p.running]), [['api', null, false, 3, 0, 1], ['web', null, false, 1, 1, 0], ['chan_1', 'Launch', true, 2, 0, 0]]);
  assert.equal(all.sessions, undefined);
  assert.deepEqual([one.projects.length, one.sessions.map((s: any) => s.machine)], [1, ['web', 'web']]);
  assert.deepEqual(none, { projects: [], sessions: [] });
  assert.equal(page.link, 'https://claude.ai/code/session_1');
  // A teammate may read some of alice's sessions, and still has only their own here.
  assert.deepEqual(JSON.parse(pg.as(id('fay'), `select public.app_projects('api')`)), { projects: [], sessions: [] });
});

test('filters and deletion apply before search limits, and dashboard reads stay owner scoped', { skip }, () => {
  const as = (q: string) => pg.as(id('solo'), q);
  as(`insert into public.sf_sessions (id,machine_id,agent,account,native_id,meta,updated_at,state,deleted_at)
    select 'bulk-'||g,'${machine('solo')}','codex',case when g=0 then 'rare' else 'work' end,g,'p1.{}',now()-interval '1 day'*(121-g),
      case when g=0 then 'waiting' else 'idle' end, case when g=1 then now() end from generate_series(0,120) g;
    insert into public.sf_messages (session_id,seq,body)
      select 'bulk-'||g,2,'p1.{"role":"assistant","text":"needle"}' from generate_series(0,120) g;
    insert into public.sf_messages (session_id,seq,body)
      select 'bulk-2',g,'p1.{"role":"user","text":"needle needle needle"}' from generate_series(3,303) g;`);
  assert.equal(as("select count(*) from public.sf_hybrid_search('needle',match_count=>100)"), '100');
  assert.equal(as("select session_id from public.sf_hybrid_search('needle',filter_account=>'rare')"), 'bulk-0');
  assert.equal(as("select count(*) from public.sf_search_hits('needle') where session_id='bulk-1'"), '0');
  const activity = JSON.parse(as('select public.app_machine_activity()'))[machine('solo')];
  assert.ok(activity.count >= 120 && activity.recent.length < 120);
  assert.equal(as("select count(*) from pg_indexes where indexname in ('sf_messages_embedding','sf_chunks_embedding')"), '0');
  const vector = lit(JSON.stringify(Array(384).fill(0.5)));
  pg.sql(`update public.sf_messages set embedding=${vector} where session_id='bulk-2' and seq=2;`);
  const hit = as(`select session_id || ':' || seq || ':' || keyword_rank || ':' || semantic_rank
    from public.sf_hybrid_search('needle',${vector},1)`);
  assert.equal(hit, 'bulk-2:3:1:1', 'the best keyword and vector may belong to different messages');
  // A real machine may be named web. Only sf_save's synthetic machine lacks Attach.
  const now = JSON.parse(as(`update public.sf_machines set name='web' where id='${machine('solo')}'; select public.app_now()`));
  as(`update public.sf_machines set name='solo-laptop' where id='${machine('solo')}'`);
  const latest = now.find((s: any) => s.id === 'bulk-0');
  assert.equal(latest.last_message, 'needle');
  assert.equal(latest.attach, 'sf attach bulk-0');
  assert.equal(now.filter((s: any) => s.state === 'idle').length <= 6, true);
  assert.doesNotMatch(pg.as(id('fay'), 'select public.app_now()'), /bulk-/);
  // A session's page: the last messages, oldest first, and those before them.
  as(`insert into public.sf_messages (session_id,seq,body) values ('bulk-2',304,'p1.' || jsonb_build_object('role','assistant','text',repeat('a',5000) || repeat('b',5000))::text);
    update public.sf_sessions set progress='p1.{"last":"building"}', progress_at=now(), synced_at=now() where id='bulk-2';`);
  const page = (rest: string) => JSON.parse(as(`select public.app_session('bulk-2'${rest})`));
  const last = page(', 3');
  assert.deepEqual([last.messages.map((m: any) => m.seq), last.more, last.session.attach, last.session.progress, last.online], [[302, 303, 304], true, 'sf attach bulk-2', { last: 'building' }, true]);
  assert.match(last.messages[2].text, /^a{4000}\n\[\.\.\. 2000 characters left out \.\.\.\]\nb{4000}$/);
  assert.deepEqual([page(', 3, 4').messages.map((m: any) => m.seq), page(', 3, 4').more], [[2, 3], false]);
  assert.equal(as("select public.app_session('bulk-1')"), '', 'a deleted one is not there');
  // What came between them: what the agent said and did, without what its tools printed.
  const body = (...steps: object[]) => `'p1.' || ${lit(JSON.stringify(steps))}`;
  as(`insert into public.sf_steps (session_id,seq,turn,body) values
    ('bulk-2',900,151,${body({ kind: 'message', role: 'assistant', text: 'I will look.', ts: 't1' }, { kind: 'tool_call', name: 'shell', input: { command: 'x'.repeat(300) }, ts: 't2' }, { kind: 'tool_result', output: 'secret output', ts: 't3' })}),
    ('bulk-2',901,152,${body({ kind: 'tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: src/a.ts\n', ts: 't4' })}),
    ('bulk-2',100,2,${body({ kind: 'message', text: 'long before', ts: 't0' })})`);
  assert.deepEqual(page(', 3').steps, [{ turn: 151, ts: 't1', text: 'I will look.' }, { turn: 151, ts: 't2', tool: 'shell', on: 'x'.repeat(160) }, { turn: 152, ts: 't4', tool: 'apply_patch', on: 'src/a.ts' }]);
  assert.deepEqual(page(', 3, 4').steps, [], 'only those of the messages shown');
  // A turn that ended in a question waits for its person: for a week, and whatever a damaged progress says.
  const state = (progress: string) => as(`select public.app_state('idle', now(), null, ${lit(progress)})`);
  const needs = (days: number) => `p1.${JSON.stringify({ needs: 'Which one?', moved: new Date(Date.now() - days * 86_400_000).toISOString() })}`;
  assert.deepEqual([needs(1), needs(8), 'p1.{"needs":"x","moved":"soon"}', 'p1.{"needs":', 'p1.{"last":"x"}'].map(state), ['waiting', 'idle', 'idle', 'idle', 'idle']);
  // A state that says it runs is believed for two hours, or ten minutes once its machine sees no turn.
  const runs = (state: string, since: string, moved?: string) => as(`select public.app_state('${state}', now() - interval '${since}', ${moved ? `now() - interval '${moved}'` : 'null'}, null)`);
  assert.deepEqual([runs('running', '1 minute'), runs('running', '20 minutes'), runs('running', '20 minutes', '25 minutes'), runs('running', '2 days', '2 days'), runs('waiting', '2 days'), runs('waiting', '8 days')],
    ['running', 'idle', 'running', 'idle', 'waiting', 'idle']);
  as(`insert into public.sf_live (id,session_id,machine_id,body,sig)
    select gen_random_uuid(),'bulk-0','${machine('solo')}','x','y' from generate_series(1,45)`);
  const recent = `select count(*) from public.sf_recent_live(array['bulk-0'],'${machine('solo')}')`;
  assert.equal(as(recent), '30');
  assert.equal(pg.as(id('fay'), recent), '0');
});

test('a sign-in that was ended is refused by every function that runs without the policies', { skip }, () => {
  const t = team('ended', ['carol']);
  const claims = { session_id: ENDED };
  const said = (q: string) => pg.tryAs(id('alice'), `select ${q}`, claims);
  for (const q of [
    `public.sf_permission_ls()`, `public.sf_permission_ls('ended')`, `public.sf_permission_log('ended')`, `public.sf_permission_unused('ended')`,
    `public.sf_permission_check('sf:ReadSession', 'sfn:ended:team')`, `public.sf_permission_team('ended', '${machine('alice')}')`, `public.sf_permission_session('ended', 'x', '${machine('alice')}')`,
    `public.app_team_access('ended')`, `public.sf_team_read('carol-pay', 'sf:ReadFiles')`, `public.sf_command_sender(gen_random_uuid())`,
    `public.sf_team_command(gen_random_uuid(), '${machine('carol')}', '${machine('alice')}', 'send', 'b', 's', 'carol-pay')`,
    `public.sf_save('chat', '[{"role": "user", "text": "hello"}]')`, `public.sf_search_hits('refund'::tsquery)`,
    `public.sf_pair_create('${'0'.repeat(32)}', '${'0'.repeat(64)}', 'w', '${machine('alice')}')`,
    `public.app_browser_claim('x', 'y', 'z')`, `public.app_browser_remove(gen_random_uuid())`,
  ]) assert.match(said(q).error ?? '', /this sign-in was ended; run sf login/, q);
  // What the policies ask, asked by itself, gives nothing either.
  for (const q of [`count(*) from public.sf_team_sessions('sf:ListSessions')`, `count(*) from public.sf_scopes('sf:ListSessions')`, `count(*) from public.sf_my_rules('sf:ListSessions')`, 'count(*) from public.sf_team_machines()']) {
    assert.equal(said(q).out, '0', q);
  }
  assert.deepEqual(JSON.parse(said('public.sf_directory()').out), { people: {}, teams: {} });
  assert.equal(said('public.app_topics() is null').out, 't');
  assert.equal(said('public.sf_count_call() is null').out, 't');
  t.remove();
});

test('the last two Owners who take each other\'s role away at once: one of them stays', { skip }, async () => {
  const t = team('duel', ['ben']);
  rpc('alice', 'sf_permission_grant', { team_name: 'duel', who: email('ben'), role_name: 'Owner', on_scope: 'team' });
  const undo = (p: Who, other: Who) => `select public.sf_permission_grant('duel', '${email(other)}', 'Owner', 'team', '${machine(p)}', undo => true)`;
  // Alice's change is made and not yet committed when Ben's begins.
  const first = pg.start(id('alice'), `${undo('alice', 'ben')}; select pg_sleep(1.5)`);
  await new Promise((ok) => setTimeout(ok, 500));
  const second = pg.tryAs(id('ben'), undo('ben', 'alice'));
  assert.equal(await first, 0);
  assert.match(second.error ?? second.out, /Not allowed: sf:ManageMembers|don't manage/);
  assert.equal(pg.sql(`select public.sf_owner_count(id) from public.sf_teams where name = 'duel'`), '1');
  t.remove();
});

test('an address a member has now may be another member\'s in the team', { skip }, () => {
  const t = team('moved', ['hal']);
  // Hal's account gets a new address, and the team invited that address before it was his.
  pg.sql(`update auth.users set email = 'hal-new@example.test' where id = '${id('hal')}'`);
  rpc('alice', 'sf_permission_member', { team_name: 'moved', who: 'hal-new@example.test' });
  const members = () => rpc('alice', 'sf_permission_ls', { team_name: 'moved' }).members.map((m: { email: string }) => m.email).sort();
  assert.deepEqual(members(), [email('alice'), 'hal-new@example.test', email('hal')]);
  assert.match(rpc('hal', 'sf_permission_member_rm', { team_name: 'moved', who: 'hal-new@example.test' }).error, /sf:ManageMembers/, 'the invite is not his own membership');
  assert.equal(rpc('alice', 'sf_permission_member_rm', { team_name: 'moved', who: 'hal-new@example.test' }).removed, 'hal-new@example.test');
  assert.equal(rpc('hal', 'sf_permission_member_rm', { team_name: 'moved', who: 'hal-new@example.test' }).removed, email('hal'), 'with no other, it is him');
  pg.sql(`update auth.users set email = '${email('hal')}' where id = '${id('hal')}'`);
  t.remove();
});

test('a machine\'s offer is to its own team, and what would turn one on keeps the other', { skip }, () => {
  const [t, u] = [team('offers', ['ben', 'carol']), team('elsewhere', ['carol', 'dan'])];
  t.grant('alice', 'ben', 'Admin');
  u.grant('alice', 'carol', 'Admin');
  u.grant('alice', 'dan', 'Admin');
  const send = (p: Who, kind: string) => rpc(p, 'sf_team_command', {
    id: `00000000-0000-0000-0000-${String(Math.floor(Math.random() * 1e12)).padStart(12, '0')}`, target: machine('carol'), sender: machine(p), kind, body: 'b', sig: 's', session: 'offers-1' });
  // A session of the first team's, from another machine of hers, goes on at one she put in the second team.
  const other = '00000000-0000-0000-0000-000000000377';
  pg.sql(`insert into public.sf_machines (id, owner_id, name, platform) values ('${other}', '${id('carol')}', 'carol-old', 'linux');
    insert into public.sf_sessions (id, owner_id, machine_id, host_machine, agent, account, native_id, meta, updated_at)
      values ('offers-1', '${id('carol')}', '${other}', '${machine('carol')}', 'claude', 'd', 'o', 'p1.{"cwd":"/x/quarry"}', now())`);
  const offer = (more: object) => rpc('carol', 'sf_permission_machine', { team_name: 'elsewhere', machine_name: 'carol-laptop', ...more });
  offer({ commands: true, start: true });
  assert.match(send('ben', 'send').error, /doesn't take commands from the team/);
  offer({ start: true });
  assert.match(send('ben', 'send').error, /put machine carol-laptop --commands on --start on\)/);
  offer({ commands: true });
  assert.match(send('dan', 'start').error, /put machine carol-laptop --start on --commands on\)/);
  offer({ join_team: false });
  pg.sql(`delete from public.sf_machines where id = '${other}'`);
  t.remove();
  u.remove();
});

test('who changes what a project covers holds what others were given on it', { skip }, () => {
  const t = team('cover', ['ben', 'carol', 'dan']);
  t.role('alice', { Role: 'policies', Actions: ['sf:ManagePolicies'] });
  t.grant('alice', 'ben', 'policies');
  const cover = (p: Who, repo: string) => rpc(p, 'sf_permission_project', { team_name: 'cover', project_name: 'pay', repos: [repo] });
  assert.equal(cover('ben', 'pay-*').project, 'pay');
  t.grant('alice', 'dan', 'Member', 'project:pay');
  const refused = /a role on a project that you don't have/;
  assert.match(cover('ben', 'secret-*').error, refused);
  // Nor by letting go of what another project, with the grant on it, then takes.
  const other = (p: Who, fn: string, args = {}) => rpc(p, fn, { team_name: 'cover', project_name: 'pay-secret', ...args });
  assert.equal(other('ben', 'sf_permission_project', { repos: ['pay-secret'] }).project, 'pay-secret');
  assert.match(other('ben', 'sf_permission_project', { repos: ['elsewhere'] }).error, refused);
  assert.match(other('ben', 'sf_permission_project_rm').error, refused);
  assert.ok(!other('alice', 'sf_permission_project_rm').error);
  assert.equal(cover('alice', 'secret-*').project, 'pay');
  t.remove();
});

test('someone who joins or leaves while the team is changed waits their turn', { skip }, async () => {
  const t = team('queue', ['ben']);
  rpc('alice', 'sf_permission_member', { team_name: 'queue', who: email('dan') });
  const change = (what: string) => `select public.sf_permission_${what}`;
  for (const [mine, theirs] of [['carol', 'me'], ['fay', 'me']] as [Who, string][]) {
    const first = pg.start(id('alice'), `${change(`member('queue', '${email(mine)}', '${machine('alice')}')`)}; select pg_sleep(1)`);
    await new Promise((ok) => setTimeout(ok, 300));
    const second = pg.tryAs(id('dan'), change(`${mine === 'carol' ? 'member' : 'member_rm'}('queue', '${theirs}', '${machine('dan')}')`));
    assert.equal(await first, 0);
    assert.equal(second.error, undefined);
  }
  t.remove();
});
