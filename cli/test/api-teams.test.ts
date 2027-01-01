import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startPg, type Pg } from './pg.js';

/**
 * What the contract can't ask of the API's database functions, in a real Postgres: what teammates and tokens
 * reach through them, that sf before the API still works beside them, and what they cost. The rules
 * themselves are in teams.test.ts. Skipped where Postgres or pgvector isn't installed, or as root.
 */

const started = startPg();
const pg = started.pg as Pg;
const skip = started.why ? `no Postgres here: ${started.why}` : false;

const people = ['ann', 'ben', 'eve'] as const;
type Who = (typeof people)[number];
const id = (p: Who) => `00000000-0000-0000-0000-00000000000${people.indexOf(p) + 1}`;
const machine = (p: Who) => `00000000-0000-0000-0000-00000000010${people.indexOf(p) + 1}`;
const lit = (v: string) => `'${v.replaceAll("'", "''")}'`;
const p1 = (o: object) => `p1.${JSON.stringify(o)}`;

type Said = { code?: string; message?: string; [k: string]: any };
/** One operation as someone: its answer, or the error's body. */
function ask(p: Who, op: string, body: object = {}, jwt?: Record<string, unknown>): Said {
  const { out, error } = pg.tryAs(id(p), `select public.sf_api_${op}(${lit(JSON.stringify(body))}::jsonb)::text`, jwt);
  if (error === undefined) return JSON.parse(out);
  const said = /ERROR: {2}(\{.*\})$/m.exec(error)?.[1];
  assert.ok(said, `${op}: ${error}`);
  return JSON.parse(said);
}
const session = (p: Who, sid: string, over: object = {}) => ({
  record: { id: sid, machine_id: machine(p), agent: 'claude', account: 'work', native_id: sid, meta: p1({ title: sid, cwd: `/home/${p}/code/payments` }), line_count: 2, updated_at: '2026-01-02T03:04:05Z', ...over },
  messages: [{ seq: 2, body: p1({ role: 'user', text: `refunds in ${sid}` }) }],
  steps: [{ seq: 1, turn: 1, body: p1([]) }],
});

before(() => {
  if (skip) return;
  pg.sql(`
    insert into public.sf_allowed_emails values ${people.map((p) => `('${p}@example.test')`).join(',')};
    insert into auth.users (id, email) values ${people.map((p) => `('${id(p)}', '${p}@example.test')`).join(',')};`);
  for (const p of people) {
    ask(p, 'machines_save', { id: machine(p), name: `${p}-laptop`, platform: 'linux-x64' });
    assert.deepEqual(ask(p, 'store_write', { sessions: [session(p, `${p}-pay`)] }).failed, []);
  }
  const team = (p: Who, fn: string, args: string) => pg.as(id(p), `select public.sf_permission_${fn}(${args}, machine => '${machine(p)}')`);
  team('ann', 'team', `team_name => 'acme'`);
  team('ann', 'member', `team_name => 'acme', who => 'ben@example.test'`);
  team('ben', 'member', `team_name => 'acme', who => 'me'`);
  team('ann', 'project', `team_name => 'acme', project_name => 'pay', repos => array['payments'], machines => '{}'::text[]`);
});
after(() => pg?.stop());

test('a teammate reads what the team shows them, changes none of it, and an outsider sees nothing', { skip }, () => {
  assert.deepEqual(ask('ben', 'ls', { whose: 'others' }).sessions.map((s: Said) => s.id), ['ann-pay']);
  assert.deepEqual(ask('ben', 'ls', { whose: 'mine' }).sessions.map((s: Said) => s.id), ['ben-pay']);
  assert.equal(ask('ben', 'ls').sessions.length, 2);
  assert.equal(ask('ben', 'store_read', { id: 'ann-pay', what: 'messages' }).rows.length, 1);
  assert.deepEqual(ask('ben', 'machines', { whose: 'others', fields: ['name'] }).machines, [{ id: machine('ann'), name: 'ann-laptop' }]);
  const reach = ask('ben', 'access', { sessions: ['ann-pay', 'ben-pay', 'eve-pay'] });
  assert.deepEqual(reach.sessions, ['ann-pay', 'ben-pay']);
  assert.equal(reach.people[id('ann')], 'ann@example.test');
  assert.deepEqual(Object.values(reach.teams), ['acme']);
  assert.deepEqual(ask('ben', 'access', { sessions: ['ann-pay', 'ben-pay'], write: true }).sessions, ['ben-pay']);

  const theirs = session('ben', 'ann-pay');
  assert.deepEqual(ask('ben', 'store_write', { sessions: [theirs, session('ben', 'ben-pay')] }), { saved: 1, failed: [{ id: 'ann-pay', code: 'not_found', message: 'There is no such session.' }] });
  assert.deepEqual(ask('ben', 'store_write', { sessions: [{ ...theirs, partial: true }] }).failed.map((f: Said) => f.code), ['not_found']);
  assert.deepEqual(ask('ben', 'sessions_save', { sessions: [{ id: 'ann-pay', state: 'idle' }] }).failed.map((f: Said) => f.code), ['not_found']);
  assert.deepEqual(ask('ben', 'rm', { ids: ['ann-pay'] }), { ids: [] });
  assert.equal(ask('ben', 'machines_rm', { id: machine('ann') }).code, 'not_found');
  assert.equal(ask('ben', 'commands_take', { machine: machine('ann') }).code, 'not_found');
  assert.equal(pg.sql(`select body from public.sf_messages where session_id = 'ann-pay'`), session('ann', 'ann-pay').messages[0].body);

  assert.deepEqual(ask('eve', 'ls', { whose: 'others' }).sessions, []);
  assert.equal(ask('eve', 'store_read', { id: 'ann-pay', what: 'steps' }).code, 'not_found');
});

test('a teammate\'s steps need sf:ReadTranscript, and each reading is logged', { skip }, () => {
  const logged = () => Number(pg.sql(`select count(*) from public.sf_audit where action = 'sf:ReadTranscript'`));
  const had = logged();
  const denied = () => Number(pg.sql(`select count(*) from public.sf_audit where action = 'sf:ReadTranscript' and decision = 'DENY'`));
  // Every member may see the team's sessions; what was done in them takes a role that says so.
  assert.equal(ask('ben', 'store_read', { id: 'ann-pay', what: 'steps' }).code, 'denied');
  assert.deepEqual([logged(), denied()], [had + 1, 1], 'a refusal is logged too');
  for (const p of ['ben', 'eve'] as Who[]) assert.equal(pg.as(id(p), `select * from public.sf_steps_of('ann-pay')`), '||', 'the function that runs without the policies, asked by itself');
  const grant = (undo: boolean) => pg.as(id('ann'), `select public.sf_permission_grant(team_name => 'acme', who => 'ben@example.test', role_name => 'Member', on_scope => 'team', undo => ${undo}, machine => '${machine('ann')}')`);
  grant(false);
  const before = logged();
  assert.deepEqual(ask('ben', 'store_read', { id: 'ann-pay', what: 'steps' }), { rows: [{ seq: 1, turn: 1, body: 'p1.[]' }] });
  assert.equal(logged(), before + 1);
  grant(true);
  assert.equal(ask('ann', 'store_read', { id: 'ann-pay', what: 'steps' }).rows.length, 1, 'her own');
  const guard = (name: string, action: string) => pg.as(id('ann'), `select public.sf_permission_policy(team_name => 'acme', doc => ${lit(JSON.stringify({ Policy: name, Statement: [{ Effect: 'Deny', Action: action }] }))}::jsonb, machine => '${machine('ann')}')`);
  guard('no-messages', 'sf:ReadSession');
  assert.equal(ask('ben', 'store_read', { id: 'ann-pay', what: 'messages' }).code, 'denied', 'to list a session is not to read it');
  assert.deepEqual(ask('ben', 'access', { sessions: ['ann-pay'] }).sessions, []);
  pg.as(id('ann'), `select public.sf_permission_policy_rm(team_name => 'acme', policy_name => 'no-messages', machine => '${machine('ann')}')`);
});

test('a command to a teammate\'s machine: refused in words, taken with who sent it, withdrawn by its sender', { skip }, () => {
  const send = (cid = randomUUID()) => ({ cid, out: ask('ben', 'commands_send', { id: cid, target_machine: machine('ann'), sender_machine: machine('ben'), kind: 'send', session_id: 'ann-pay', body: 'x1.b', sig: 's' }) });
  const refused = send().out;
  assert.equal(refused.code, 'denied');
  assert.match(refused.message!, /sf:SendMessage|doesn't take commands/);
  assert.equal(pg.sql(`select count(*) from public.sf_audit where action = 'sf:SendMessage' and decision = 'DENY'`), '1', 'and logged');
  pg.as(id('ann'), `select public.sf_permission_grant(team_name => 'acme', who => 'ben@example.test', role_name => 'Admin', on_scope => 'team', machine => '${machine('ann')}')`);
  pg.as(id('ann'), `select public.sf_permission_machine(team_name => 'acme', machine_name => 'ann-laptop', machine => '${machine('ann')}', commands => true)`);
  const { cid, out } = send();
  assert.deepEqual(out, {});
  assert.deepEqual(send(cid).out, {}, 'the same one again');
  assert.equal(ask('ann', 'beat', { machine: machine('ann') }).waiting, true);
  const [got] = ask('ann', 'commands_take', { machine: machine('ann') }).commands;
  assert.deepEqual([got.id, got.kind, got.sender_owner, got.sender.email, got.sender.allowed], [cid, 'send', id('ben'), 'ben@example.test', true]);
  assert.deepEqual(ask('ann', 'commands_done', { id: cid, status: 'withdrawn' }), { changed: false }, 'not hers to take back');
  assert.deepEqual(ask('ben', 'commands_done', { id: cid, status: 'done' }), { changed: false }, 'nor his to answer');
  assert.deepEqual(ask('ben', 'commands_done', { id: cid, status: 'withdrawn' }), { changed: true });

  const next = send().cid;
  ask('ann', 'commands_done', { id: next, status: 'done', result: 'x1.r', result_sig: 's' });
  assert.equal(ask('ben', 'replies', { commands: [next] }).commands[0].result, 'x1.r');
  const copy = { id: randomUUID(), session_id: 'ann-pay', machine_id: machine('ann'), body: 'x1.copy', sig: 's', reader: id('ben'), reader_machine: machine('ben') };
  assert.deepEqual(ask('ann', 'live_send', { events: [copy] }), {});
  assert.deepEqual(ask('ben', 'replies', { reader_machine: machine('ben') }).events.map((e: Said) => e.body), ['x1.copy']);
  assert.deepEqual(ask('ben', 'replies', { sessions: ['ann-pay'] }).events, []);
  assert.equal(ask('ann', 'live_send', { events: [{ ...copy, id: randomUUID(), reader: id('eve'), reader_machine: machine('eve') }] }).code, 'denied');
});

test('sf doctor learns that the files are open to anyone, and only that', { skip }, () => {
  assert.deepEqual(ask('ann', 'doctor').warnings, []);
  pg.sql(`update storage.buckets set public = true where id = 'sf-traces'`);
  try {
    assert.match(ask('eve', 'doctor').warnings[0], /can be downloaded by anyone/);
    assert.ok(pg.tryAs(id('eve'), 'select * from storage.buckets').error, 'the table itself stays closed');
  } finally {
    pg.sql(`update storage.buckets set public = false where id = 'sf-traces'`);
  }
});

test('a token with a scope reads no more through these than it, own sessions included', { skip }, () => {
  const sign = randomUUID();
  pg.sql(`insert into auth.sessions values ('${sign}', '${id('ann')}');
    insert into public.sf_tokens (owner_id, name, token_hash, refresh_token, session_id, scope) values ('${id('ann')}', 'list', 'h', 'r', '${sign}', '{"actions": ["sf:ListSessions"]}');`);
  const jwt = { session_id: sign };
  assert.ok(ask('ann', 'ls', {}, jwt).sessions.length);
  assert.equal(ask('ann', 'store_read', { id: 'ann-pay', what: 'messages' }, jwt).code, 'denied');
  assert.equal(ask('ann', 'store_read', { id: 'ann-pay', what: 'steps' }, jwt).code, 'denied');
  assert.deepEqual(ask('ann', 'access', { sessions: ['ann-pay'] }, jwt).sessions, []);
  assert.deepEqual(ask('ann', 'machines', {}, jwt).machines, []);
  assert.deepEqual(ask('ann', 'store_search', { text: 'refunds' }, jwt).hits, []);
});

test('every function of the API asks for a sign-in that wasn\'t ended, and nobody else may call one', { skip }, () => {
  const fns = pg.sql(`select proname from pg_proc where pronamespace = 'public'::regnamespace and proname like 'sf\\_api\\_%' order by 1`).split('\n');
  assert.equal(fns.length, 58);
  for (const fn of fns) assert.equal(ask('ann', fn.slice('sf_api_'.length), {}, { session_id: randomUUID() }).code, 'signed_out', fn);
  assert.equal(pg.sql(`select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and (proname like 'sf\\_api\\_%' or proname like 'sf\\_call\\_%' or proname in ('sf_steps_of', 'sf_files_public')) and has_function_privilege('anon', p.oid, 'execute')`), '0');
  assert.equal(pg.sql(`select string_agg(proname, ',') from pg_proc p where p.pronamespace = 'public'::regnamespace and prosecdef and (proname like 'sf\\_api\\_%' or proname like 'sf\\_call\\_%')`), '', 'they run as the caller');
});

test('sf from before the API works beside it: its writes make a change that was read before them stale', { skip }, () => {
  const [{ revision }] = ask('ann', 'machines', { ids: [machine('ann')] }).machines;
  pg.as(id('ann'), `update public.sf_machines set last_seen = now(), load1 = 2 where id = '${machine('ann')}';`);
  assert.equal(ask('ann', 'machines', { ids: [machine('ann')] }).machines[0].revision, revision, 'a heartbeat doesn\'t');
  pg.as(id('ann'), `update public.sf_machines set name = 'renamed' where id = '${machine('ann')}';`);
  assert.equal(ask('ann', 'machines_save', { id: machine('ann'), name: 'other', revision }).code, 'conflict');
  pg.as(id('ann'), `insert into public.sf_keyring (by_recovery) values ('{"k": 1}');`);
  const ring = ask('ann', 'keyring_show').keyring;
  pg.as(id('ann'), `update public.sf_keyring set by_recovery = '{"k": 2}';`);
  assert.equal(ask('ann', 'keyring_save', { by_recovery: { k: 3 }, revision: ring.revision }).code, 'conflict');
  assert.ok(ask('ann', 'keyring_save', { by_recovery: { k: 2 } }).revision, 'what is there already is no conflict');
});

test('an upload writes only what it names, so the state that was saved meanwhile stays', { skip }, () => {
  ask('ann', 'sessions_save', { sessions: [{ id: 'ann-pay', state: 'running', state_at: '2026-01-02T03:04:05Z', chunks: 'p1.["a"]' }] });
  // Two with files and one without: each keeps what its own record leaves out.
  const out = ask('ann', 'store_write', { sessions: [session('ann', 'ann-pay'), session('ann', 'ann-2', { chunks: 'p1.["b"]' }), session('ann', 'ann-3')] });
  assert.equal(out.saved, 3);
  const row = ask('ann', 'ls', { ids: ['ann-pay'] }).sessions[0];
  assert.deepEqual([row.state, row.chunks], ['running', 'p1.["a"]']);
  assert.equal(ask('ann', 'ls', { ids: ['ann-2'] }).sessions[0].chunks, 'p1.["b"]');
});

test('a large session uploaded again from its start is saved in time, whatever plan Postgres picks', { skip }, () => {
  const rows = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ seq: from + i, turn: 1, body: 'p1.[]' }));
  const part = (from: number, n: number, to: number) => ({ ...session('ann', 'ann-large'), messages: [], steps: rows(from, n), replace: { messages: { from: 0 }, steps: { from, to } } });
  ask('ann', 'store_write', { sessions: [part(0, 6000, 6000)] });
  // The plan it picked for a real one: each row there compared with each that comes, 36 million times.
  const body = lit(JSON.stringify({ sessions: [part(0, 5999, 6000)] }));
  const { error } = pg.tryAs(id('ann'), `set local enable_hashjoin = off; set local enable_mergejoin = off; set local statement_timeout = '8s'; select public.sf_api_store_write(${body}::jsonb)`);
  assert.equal(error, undefined);
  assert.equal(pg.sql(`select count(*) from public.sf_steps where session_id = 'ann-large'`), '5999', 'and what is no longer there is gone');
  pg.sql(`delete from public.sf_sessions where id = 'ann-large'`);
});

test('a record that names files as sf never does leads to none of them', { skip }, () => {
  ask('ben', 'store_write', { sessions: [session('ben', 'ben-files', { chunks: 'p1.["0-a.gz","../../other/0-b.gz","a/b",".."]' })] });
  assert.deepEqual(ask('ben', 'files_get', { session_id: 'ben-files', what: 'transcript' }).names, ['0-a.gz']);
});

test('one session the database can\'t take keeps no other from being saved', { skip }, () => {
  const [good, bad, worse] = ['ann-good', 'ann-bad', '../ann'].map((s) => session('ann', s));
  bad.messages[0].seq = 'two' as any;
  const out = ask('ann', 'store_write', { sessions: [good, bad, worse] });
  assert.equal(out.saved, 1);
  assert.deepEqual(out.failed.map((f: Said) => [f.id, f.code]), [['ann-bad', 'invalid'], ['../ann', 'invalid']]);
  assert.deepEqual(ask('ann', 'ls', { ids: ['ann-bad'] }).sessions, [], 'nothing of it is there');
  assert.equal(ask('ann', 'store_write', { sessions: [good, good] }).code, 'invalid');
});

test('lists by when sessions moved go on where they stopped, though many moved at once', { skip }, () => {
  const all = Array.from({ length: 45 }, (_, i) => session('eve', `eve-${i}`, { account: 'many', state: 'idle', ...(i % 3 && { state_at: `2026-02-0${1 + (i % 2)}T00:00:00Z` }), updated_at: `2026-02-0${1 + (i % 4)}T00:00:00Z` }));
  ask('eve', 'store_write', { sessions: all });
  for (const [order, at] of [['updated', 'updated_at'], ['state', 'state_at'], ['id', 'id']] as const) {
    const whole = ask('eve', 'ls', { account: 'many', order }).sessions as Said[];
    assert.equal(whole.length, 45);
    if (order !== 'id') assert.deepEqual(whole.map((s) => s[at] ?? ''), whole.map((s) => s[at] ?? '').sort().reverse(), order);
    const from = (n: number) => JSON.stringify([n, order === 'id' ? [whole[n - 1].id] : [whole[n - 1].id, whole[n - 1][at] ?? '-infinity']]);
    assert.deepEqual(ask('eve', 'ls', { account: 'many', order, next: from(20) }).sessions, whole.slice(20), `${order}, gone on after 20`);
  }
});

test('nothing here reads everyone\'s rows to find the caller\'s', { skip }, () => {
  // 200 people with 250 sessions each, and commands for some of them.
  pg.sql(`
    insert into public.sf_allowed_emails select 'many-' || n || '@example.test' from generate_series(1, 200) n;
    insert into auth.users (id, email) select ('00000000-0000-0000-0001-' || lpad(n::text, 12, '0'))::uuid, 'many-' || n || '@example.test' from generate_series(1, 200) n;
    insert into public.sf_machines (id, owner_id, name, platform) select ('00000000-0000-0000-0002-' || right(u.id::text, 12))::uuid, u.id, 'm', 'linux' from auth.users u where u.email like 'many-%';
    insert into public.sf_sessions (id, owner_id, machine_id, agent, account, native_id, meta, updated_at)
      select right(m.id::text, 4) || '-' || n, m.owner_id, m.id, 'claude', 'work', n::text, 'p1.{"title": "made up"}', now() - n * interval '1 minute' from public.sf_machines m, generate_series(1, 250) n where m.name = 'm';
    insert into public.sf_messages (session_id, seq, owner_id, body) select id, 2, owner_id, 'p1.{"role": "user", "text": "made up"}' from public.sf_sessions where native_id in ('1', '2', '3');
    insert into public.sf_steps (session_id, seq, turn, owner_id, body) select session_id, 1, 1, owner_id, 'p1.[]' from public.sf_messages where session_id ~ '^[0-9]';
    insert into public.sf_live (id, owner_id, session_id, machine_id, body, sig) select gen_random_uuid(), owner_id, id, machine_id, 'e1.b', 's' from public.sf_sessions where native_id in ('1', '2', '3');
    insert into public.sf_commands (id, owner_id, target_machine, sender_machine, body, sig) select gen_random_uuid(), owner_id, id, id, 'e1.b', 's' from public.sf_machines where name = 'm';
    analyze;`);
  const me = '00000000-0000-0000-0001-000000000007';
  const mine = '00000000-0000-0000-0002-000000000007';
  const jwt = JSON.stringify({ sub: me, session_id: me });
  /** Rows that a call read from each table, by whichever way: the statistics Postgres keeps of a transaction. */
  const reads = (op: string, body: object) => {
    const out = pg.sql(`begin;
      select set_config('request.jwt.claim.sub', '${me}', true), set_config('request.jwt.claims', '${jwt}', true) \\g /dev/null
      set local role authenticated;
      select count(*) from (select public.sf_api_${op}(${lit(JSON.stringify(body))}::jsonb)) x \\g /dev/null
      reset role;
      select relname || ' ' || pg_stat_get_xact_tuples_returned(oid) + coalesce((select sum(pg_stat_get_xact_tuples_returned(indexrelid)) from pg_index where indrelid = c.oid), 0)
        from pg_class c where relname in ('sf_sessions', 'sf_messages', 'sf_steps', 'sf_live', 'sf_commands', 'sf_machines');
      rollback;`);
    return Object.fromEntries(out.split('\n').map((l) => l.split(' ')).map(([t, n]) => [t, Number(n)]));
  };
  const one = '0007-1';
  const over: string[] = [];
  for (const [op, body, most] of [
    ['beat', { machine: mine, load: { cpus: 1 } }, 20], ['beat', { machine: mine, progress: [{ id: one, progress: 'p1.{}' }] }, 20],
    ['ls', { whose: 'mine' }, 1100], ['ls', {}, 1100], ['ls', { order: 'updated', limit: 20 }, 1100], ['ls', { ids: [one] }, 20],
    ['machines', {}, 20], ['store_read', { id: one, what: 'messages' }, 20], ['store_read', { id: one, what: 'steps' }, 20], ['access', { sessions: [one] }, 20],
    ['commands_take', { machine: mine }, 20], ['replies', { sessions: [one] }, 20], ['rm', { ids: [one] }, 20], ['sessions_save', { sessions: [{ id: one, state: 'idle' }] }, 20],
    ['live_send', { events: [{ id: randomUUID(), session_id: one, machine_id: mine, body: 'b', sig: 's' }] }, 20],
    ['store_write', { sessions: [{ record: { id: one, machine_id: mine, agent: 'claude', account: 'work', native_id: '1', meta: 'p1.{}', updated_at: '2026-01-02T03:04:05Z' }, messages: [{ seq: 2, body: 'p1.{}' }], replace: { messages: { from: 0 }, steps: { from: 0 } } }] }, 40],
  ] as const) {
    for (const [table, n] of Object.entries(reads(op, body))) {
      // A table of a few pages is read whole whatever its indexes: that costs less.
      const small = table === 'sf_machines' ? 450 : table === 'sf_commands' ? 450 : most;
      if (n > Math.max(most, small)) over.push(`${op} ${JSON.stringify(body).slice(0, 60)} read ${n} rows of ${table}`);
    }
  }
  assert.deepEqual(over, []);
});
