import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

/**
 * sf team is a front end: each subcommand is one call to a database
 * function (cli/test/teams.test.ts checks those in Postgres). Here: the right call
 * with the right arguments, refusals passed on as sf's own message, and the
 * one team picked when --team is left out. And the one thing that is not the
 * database's: a machine's own yes to teammates' commands, which put machine
 * writes on that machine or sends it, signed.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-perm-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
// A person at a terminal, whoever runs the tests (chatId).
for (const v of ['SF_CHAT', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete process.env[v];

const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { teamCommand } = await import('../src/team.js');
const { cloudId } = await import('../src/util.js');
const { loadPolicy, savePolicy } = await import('../src/remote/policy.js');
const { fakeSupabase } = await import('./fake-supabase.js');
setSecret('refresh-token', 'rt');
const cloud = fakeSupabase();

/** A team and the offer a machine's row holds, as sf_permission_machine answers them. */
const TEAM = 'eeeeeeee-0000-4000-8000-00000000000e';
const OFFER = '0ffe0000-0000-4000-8000-000000000001';

const calls: { fn: string; body: any }[] = [];
let answer: (fn: string, body: any) => unknown = () => ({});
const impl = (async (input: any, init: any) => {
  const url = new URL(String(input));
  if (url.pathname === '/auth/v1/token') return new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt2', expires_in: 3600, user: { id: 'u1' } }));
  if (!url.pathname.startsWith('/rest/v1/rpc/')) return cloud.impl(input, init);
  const fn = url.pathname.replace('/rest/v1/rpc/', '');
  const body = init?.body ? JSON.parse(init.body) : undefined;
  calls.push({ fn, body });
  const out = answer(fn, body);
  if (out instanceof Response) return out;
  return new Response(JSON.stringify(out));
}) as typeof fetch;
const sb = new Supabase({ url: 'http://127.0.0.1:1', anonKey: 'anon' } as any, impl);
const conn = { api: sb.api, sb, cfg: { machineId: 'm1', url: 'https://abc.supabase.co' } } as any;

class Died extends Error {}
const die = (msg: string): never => {
  throw new Died(msg);
};
async function run(args: string[], v: Record<string, unknown> = {}, as = conn) {
  const out: string[] = [];
  const write = process.stdout.write;
  process.stdout.write = ((s: string) => (out.push(s), true)) as any;
  try {
    await teamCommand(args, v, as, die, async () => true);
  } finally {
    process.stdout.write = write;
  }
  return out.join('');
}
const ls = { teams: [{ team: 'acme', roles: ['Owner'] }], invites: [] };

test('each subcommand is one database call, from this machine', async () => {
  answer = (fn) => (fn === 'sf_permission_ls' ? ls : fn === 'sf_permission_grant' ? { granted: 'Member' } : fn === 'sf_permission_project' ? { project: 'payments', sessions: 3 } : { invited: 'dan@example.test', until: '2026-12-28T00:00:00Z' });
  calls.length = 0;
  assert.match(await run(['grant', 'group:payments-team', 'Member'], { on: 'project:payments' }), /group:payments-team now has Member on project:payments in acme/);
  assert.deepEqual(calls.at(-1), {
    fn: 'sf_permission_grant',
    body: { team_name: 'acme', who: 'group:payments-team', role_name: 'Member', on_scope: 'project:payments', machine: 'm1', undo: false, until: null },
  });
  assert.match(await run(['put', 'project', 'payments'], { repo: 'payments*, billing*', team: 'acme' }), /3 sessions of its members are in it now/);
  assert.deepEqual(calls.at(-1)!.body, { team_name: 'acme', project_name: 'payments', machine: 'm1', repos: ['payments*', 'billing*'], machines: [] });
  // One session, by the id sf ls shows or the whole one.
  const sid = 's'.repeat(32);
  answer = (_fn, body) => ({ session: sid, team: body.share ? 'acme' : null, project: null });
  assert.match(await run(['put', 'session', sid], { team: 'acme' }), /is shared with acme: whoever has a role on the whole team can read all of it/);
  assert.deepEqual(calls.at(-1), { fn: 'sf_permission_session', body: { team_name: 'acme', session: sid, machine: 'm1', share: true } });
  assert.match(await run(['rm', 'session', sid], { team: 'acme' }), /is yours alone again/);
  assert.equal(calls.at(-1)!.body.share, false);
  answer = () => ({ session: sid, team: 'acme', project: 'payments' });
  assert.match(await run(['rm', 'session', sid], { team: 'acme' }), /the team still sees it/);
  answer = () => ({ invited: 'dan@example.test', until: '2026-12-28T00:00:00Z' });
  assert.match(await run(['invite', 'dan@example.test'], { team: 'acme' }), /\(sf login abc\.supabase\.co\), and join with: sf team join acme/);
});

test('sf team check takes the ids sf ls shows, and never expands an ambiguous one', async () => {
  answer = (_fn, body) => ({ decision: 'ALLOW', action: body.act, resource: body.res });
  const checked = async (id: string) => {
    await run(['check', 'ReadTranscript', `session/${id}`], { team: 'acme' });
    return calls.at(-1)!.body.res;
  };
  // Ids as sf ls shows them: short ones, which the database doesn't know.
  const dir = path.join(process.env.SF_HOME_OVERRIDE!, '.claude', 'projects', '-x');
  mkdirSync(dir, { recursive: true });
  const ids = ['ab10', 'ab20'].map((p) => `${p}0000-0000-4000-8000-000000000000`);
  for (const id of ids) writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({ type: 'user', sessionId: id, cwd: '/x', message: { role: 'user', content: 'hi' } }) + '\n');
  assert.equal(await checked('ab'), 'sfn:acme:session/ab');
  assert.equal(await checked('ab2'), `sfn:acme:session/${cloudId('m1', 'claude', 'default', ids[1])}`);
});

test('roles come from a file, named as the command says', async () => {
  const file = path.join(tmp, 'lead.json');
  writeFileSync(file, JSON.stringify({ Description: 'Runs a project', Extends: ['Member'], Actions: ['sf:SendMessage'] }));
  answer = () => ({ role: 'lead', actions: ['sf:ListSessions', 'sf:SendMessage'], denies: [] });
  assert.match(await run(['put', 'role', 'lead', file], { team: 'acme' }), /Role lead in acme allows 2 actions: sf:ListSessions, sf:SendMessage\./);
  assert.deepEqual(calls.at(-1)!.body.doc, { Role: 'lead', Description: 'Runs a project', Extends: ['Member'], Actions: ['sf:SendMessage'] });
  answer = () => ({ role: 'lead', actions: ['sf:ListSessions'], denies: ['sf:ReadFiles'] });
  assert.match(await run(['put', 'role', 'lead', file], { team: 'acme' }), /allows 1 action: sf:ListSessions; and denies sf:ReadFiles\./);
  answer = () => ({ role: 'lead', actions: [], denies: ['sf:ReadFiles'] });
  assert.match(await run(['put', 'role', 'lead', file], { team: 'acme' }), /Role lead in acme denies sf:ReadFiles\./);
  writeFileSync(file, JSON.stringify({ Role: 'other' }));
  await assert.rejects(run(['put', 'role', 'lead', file], { team: 'acme' }), /names the role other, not lead/);
});

test('guardrails, team machines, grants that end, and unused access', async () => {
  const { untilTime } = await import('../src/team.js');
  const now = Date.parse('2026-12-21T12:00:00Z');
  assert.equal(untilTime('7d', now), '2026-12-28T12:00:00.000Z');
  assert.equal(untilTime('90m', now), '2026-12-21T13:30:00.000Z');
  assert.equal(untilTime('2027-01-31T18:00:00Z', now), '2027-01-31T18:00:00.000Z');
  assert.equal(untilTime('soon', now), undefined);

  answer = (fn) => (fn === 'sf_permission_ls' ? ls : { granted: 'Admin', until: '2026-12-21T20:00:00Z' });
  assert.match(await run(['grant', 'fay@example.test', 'Admin'], { on: 'team', until: '8h', yes: true }), /until 2026-12-21 20:00 UTC/);
  assert.match(calls.at(-1)!.body.until, /^\d{4}-\d\d-\d\dT/);
  await assert.rejects(run(['grant', 'fay@example.test', 'Member'], { on: 'team', until: 'later' }), /--until is a time/);

  const file = path.join(tmp, 'guard.json');
  // Use the actual example printed by the CLI. Denying sf:Read* would
  // include sf:ReadPermissions, which the database refuses in a guardrail.
  writeFileSync(file, 'invalid');
  await assert.rejects(run(['put', 'policy', 'no-secrets', file], { team: 'acme' }), (err: Error) => {
    const example = JSON.parse(err.message.split('A policy is JSON: ')[1]);
    assert.equal(example.Statement[0].Action, 'sf:ReadTranscript');
    writeFileSync(file, JSON.stringify(example));
    return true;
  });
  answer = () => ({ policy: 'no-secrets', denies: ['sf:ReadTranscript'] });
  assert.match(await run(['put', 'policy', 'no-secrets', file], { team: 'acme' }), /Guardrail no-secrets in acme denies, for everyone in it: sf:ReadTranscript/);
  assert.equal(calls.at(-1)!.fn, 'sf_permission_policy');
  assert.equal(calls.at(-1)!.body.doc.Policy, 'no-secrets');

  answer = () => ({ machine: 'mini', machine_id: 'm1', team: 'acme', team_id: TEAM, offer: OFFER, commands: true, start: false, sessions: 4 });
  assert.match(await run(['put', 'machine', 'mini'], { team: 'acme', commands: 'on' }), /mini is acme's now.*may send to, approve, stop and attach to its sessions/);
  // The call says the whole offer: a flag left out is off, never whatever the database held.
  assert.deepEqual(calls.at(-1), { fn: 'sf_permission_machine', body: { team_name: 'acme', machine_name: 'mini', machine: 'm1', join_team: true, commands: true, start: false } });
  await assert.rejects(run(['put', 'machine', 'mini'], { team: 'acme', start: 'maybe' }), /--start is on or off/);
  answer = () => ({ machine: 'mini', machine_id: 'm1', team: null, team_id: null, offer: OFFER, commands: false, start: false, sessions: 0 });
  assert.match(await run(['rm', 'machine', 'mini'], { team: 'acme' }), /yours alone again/);
  assert.equal(calls.at(-1)!.body.join_team, false);
  answer = (fn) => (fn === 'sf_permission_ls' ? { ...ls.teams[0], base_role: 'Member', roles: [], projects: [{ name: 'p', repos: ['p*'], machines: [], sessions: 1 }], grants: [], machines: [{ name: 'mini', owner: 'carol@example.test', commands: true, start: false }] } : {});
  assert.match(await run([], { team: 'acme' }), /Team machines\n.*mini.*offers commands/, 'what the database holds is its owner\'s offer; whether the machine agreed is its own to say');

  answer = () => [{ email: 'hal@example.test', last_active: '2026-09-01T00:00:00Z', grants: [{ role: 'Viewer', on: 'project:website' }] }];
  assert.match(await run([], { team: 'acme', unused: '90' }), /hal@example\.test.*last 2026-09-01.*Viewer on project:website/s);
  assert.deepEqual(calls.at(-1), { fn: 'sf_permission_unused', body: { team_name: 'acme', days: 90 } });
});

test('sf team shows what teammates wrote without its control sequences; --json has the answer as it is', async () => {
  // A window title, a cleared screen, the cursor sent home, the line begun again and the 8-bit start of a sequence.
  const tail = '\x1b]0;owned\x07\x1b[2J\x1b[1;1H\r\x9b';
  const acme = {
    team: 'acme', base_role: 'Member', require_mfa: false, invite_domain: null, full: true,
    members: [{ email: 'dan@example.test', joined: true, groups: ['ops'] }],
    groups: [{ name: 'ops', parent: null }],
    roles: [{ name: 'deployer', builtin: false, description: `Deploys${tail}`, extends: ['Member'], actions: [], statement: [{ Effect: 'Allow', Action: 'sf:Send', Resource: `sfn:acme:project/web${tail}` }] }],
    policies: [{ name: 'no-prod', description: `Nobody sends to prod${tail}`, statement: [{ Effect: 'Deny', Action: ['sf:Send'], Resource: 'sfn:acme:machine/prod' }] }],
    machines: [{ name: `mini${tail}`, owner: `dan@example.test${tail}`, commands: true, start: false }],
    projects: [{ name: 'web', repos: [`web*${tail}`], machines: [`mini${tail}`], sessions: 2 }],
    grants: [{ who: 'user:dan@example.test', role: 'deployer', on: `machine:mini${tail}`, until: null }],
  };
  answer = () => acme;
  const out = await run([], { team: 'acme' });
  assert.doesNotMatch(out, /[\x00-\x09\x0b-\x1f\x7f-\x9f]|owned/);
  for (const said of ['Deploys', 'allow sf:Send on sfn:acme:project/web', 'Nobody sends to prod', 'mini  dan@example.test  offers commands', 'folder web*, machine mini', 'on machine:mini']) {
    assert.ok(out.includes(said), `${said}\n${out}`);
  }
  assert.deepEqual(JSON.parse(await run([], { team: 'acme', json: true })), acme);

  // The lists of teams and of people who no longer use theirs, too.
  answer = () => ({ teams: [{ team: 'acme', roles: [`Owner${tail}`] }], invites: [{ team: 'beta', until: `2026-12-28${tail}` }] });
  assert.equal(await run([]), 'acme  you: Owner\ninvited to beta until 2026-12-28: sf team join beta\n');
  answer = () => [{ email: `hal@example.test${tail}`, last_active: null, grants: [{ role: 'Viewer', on: `project:web${tail}` }] }];
  assert.match(await run([], { team: 'acme', unused: '90' }), /\nhal@example\.test  never  Viewer on project:web\n$/);
});

test('refusals and errors from the database read as sf messages', async () => {
  answer = (fn) => (fn === 'sf_permission_ls' ? ls : { error: "Not allowed: sf:ManageMembers on sfn:acme:team (you don't manage dan@example.test)." });
  await assert.rejects(run(['grant', 'dan@example.test', 'Admin'], { on: 'team', yes: true }), /Not allowed: sf:ManageMembers.*sf team --team/);
  answer = () => new Response(JSON.stringify({ message: 'sf_not_found: no team beta' }), { status: 400 });
  await assert.rejects(run(['log'], { team: 'beta' }), (err: Error) => err.message === 'no team beta');
  answer = () => new Response(JSON.stringify({ code: 'PGRST202', message: 'Could not find the function public.sf_permission_ls without parameters in the schema cache' }), { status: 404 });
  await assert.rejects(run([]), /run sf-setup/);
});

test('--team can be left out only with one team', async () => {
  answer = () => ({ teams: [{ team: 'acme' }, { team: 'beta' }], invites: [] });
  await assert.rejects(run(['log']), /You are in 2 teams \(acme, beta\): say which with --team/);
  answer = () => ({ teams: [], invites: [] });
  await assert.rejects(run(['log']), /You are in no team/);
  assert.match(await run([]), /You are in no team; your sessions are yours alone/);
});

test('check answers with the decision and where it came from', async () => {
  answer = (fn, body) => (fn === 'sf_permission_ls' ? ls : { decision: 'ALLOW', sid: 'Member', action: body.act, resource: body.res });
  const out = await run(['check', 'ReadTranscript', 'project/payments']);
  assert.match(out, /ALLOW sf:ReadTranscript on sfn:acme:project\/payments \(from Member\)/);
});

test("a team member's transcript comes through links that carry no sign-in, and never over plain http from elsewhere", async () => {
  const { brotliCompressSync } = await import('node:zlib');
  const { pull } = await import('../src/sync/engine.js');
  const { readFileSync } = await import('node:fs');
  const fake = fakeSupabase();
  fake.tables.sf_sessions.push({ id: 'tm1', owner_id: 'u2', machine_id: 'm2', meta: 'p1.{"file":"n-9.jsonl"}', chunks: 'p1.["c0"]' });
  fake.team.reads.set('tm1 sf:ReadTranscript', 'u2');
  fake.files.set('u2/tm1/c0', Buffer.concat([Buffer.from('c0.'), brotliCompressSync('{"line":1}\n')]));
  let elsewhere = false;
  const seen: Record<string, string>[] = [];
  const theirs = new Supabase({ url: 'http://127.0.0.1:1', anonKey: 'anon' } as any, (async (input: any, init: any) => {
    if (String(input).includes('/get/')) seen.push(init.headers);
    if (elsewhere && String(input).endsWith('/files_get')) return Response.json({ links: [{ name: 'c0', url: 'http://elsewhere.test/c0' }], expires: new Date(Date.now() + 60_000).toISOString() });
    return fake.impl(input, init);
  }) as typeof fetch).api;
  const e = { remoteId: 'tm1', nativeId: 'n-9', owner: 'dan@example.test', agent: 'claude', account: 'x', path: 'remote:tm1', updatedAt: '', sizeBytes: 0 } as const;
  assert.equal(readFileSync(await pull(theirs, e), 'utf8'), '{"line":1}\n');
  assert.deepEqual(seen, [{}]);
  elsewhere = true;
  await assert.rejects(pull(theirs, e), /https/);
});

test("put machine and rm machine carry the machine's own yes: written here, or sent signed to another of your machines", async () => {
  const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
  const { keyTag, nameTag, trustedMachines } = await import('../src/remote/device.js');
  const { openCommand, SeenIds } = await import('../src/remote/protocol.js');
  const { forget, pendingSent } = await import('../src/remote/replies.js');
  const HERE = 'aaaaaaaa-0000-4000-8000-000000000001';
  const THERE = 'bbbbbbbb-0000-4000-8000-000000000002';
  const BARE = 'cccccccc-0000-4000-8000-000000000003';
  const keys = deriveKeys(newContentKey());
  const there = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }) as { x: string };
  const key = Buffer.from(there.x, 'base64url').toString('base64');
  const fake = fakeSupabase();
  const seen = new Date().toISOString();
  fake.tables.sf_machines.push(
    { id: HERE, name: 'laptop', name_tag: nameTag(keys, HERE, 'laptop'), platform: 'test', last_seen: seen },
    { id: THERE, name: 'mini', name_tag: nameTag(keys, THERE, 'mini'), platform: 'test', last_seen: seen, device_key: key, device_key_tag: keyTag(keys, THERE, key), revoked_at: null },
    // Signed in, but it never took a command: no key of its own published.
    { id: BARE, name: 'old-box', name_tag: nameTag(keys, BARE, 'old-box'), platform: 'test', last_seen: seen },
  );
  let db: unknown;
  const asked: any[] = [];
  const impl = (async (input: any, init: any) => {
    if (!String(input).includes('/rest/v1/rpc/sf_permission_machine')) return fake.impl(input, init);
    asked.push(JSON.parse(init.body));
    return db instanceof Response ? db : new Response(JSON.stringify(db));
  }) as typeof fetch;
  const own = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl);
  const mine = { api: own.api, sb: own, keys, cfg: { url: '', anonKey: '', machineId: HERE } } as any;
  const put = (name: string, v: Record<string, unknown> = {}) => run(['put', 'machine', name], { team: 'acme', ...v }, mine);
  const offered = (machine: string, id: string, over: Record<string, unknown> = {}) => ({ machine, machine_id: id, team: 'acme', team_id: TEAM, offer: OFFER, commands: true, start: false, sessions: 2, ...over });
  const yes = { id: TEAM, name: 'acme', offer: OFFER, commands: true, start: false };
  const queued = () => fake.tables.sf_commands;

  // This machine: the yes is written here, once the database has answered, and nothing travels.
  savePolicy({ enabled: true, start: true, team: undefined });
  db = offered('laptop', HERE);
  assert.match(await put('laptop', { commands: 'on' }), /laptop is acme's now.*Teammates with the grant may send to, approve, stop and attach to its sessions, while sf remote on stays on here\./);
  assert.deepEqual(asked.at(-1), { team_name: 'acme', machine_name: 'laptop', machine: HERE, join_team: true, commands: true, start: false });
  assert.deepEqual(loadPolicy().team, yes);
  assert.equal(queued().length, 0);
  assert.equal(JSON.parse(await put('laptop', { commands: 'on', json: true })).state, 'done');
  // Remote control off here: said, since nothing is taken until it is on.
  savePolicy({ enabled: false });
  assert.match(await put('laptop', { commands: 'on' }), /once remote control is on here: sf remote on/);
  savePolicy({ enabled: true });

  // The database says no, or does not answer: the yes on this machine is as it was.
  db = { error: 'Not allowed: sf:ManageMachine on sfn:acme:team.' };
  await assert.rejects(put('laptop', { commands: 'on', start: 'on' }), /Not allowed: sf:ManageMachine/);
  db = new Response(JSON.stringify({ message: 'sf_not_found: no machine laptop' }), { status: 400 });
  await assert.rejects(put('laptop', { start: 'on' }), /no machine laptop/);
  // One that answers without the machine or the offer was set up by an older sf: nothing is written from half an answer.
  db = { machine: 'laptop', team: 'acme', commands: true, start: true, sessions: 2 };
  await assert.rejects(put('laptop', { commands: 'on', start: 'on' }), /older than this sf: run sf-setup/);
  db = offered('laptop', HERE, { offer: null, start: true });
  await assert.rejects(put('laptop', { commands: 'on', start: 'on' }), /older than this sf: run sf-setup/);
  assert.deepEqual(loadPolicy().team, yes);

  // The flags left out are off, here too; and out of the team ends it.
  db = offered('laptop', HERE, { commands: false, start: true, offer: '0ffe0000-0000-4000-8000-000000000002' });
  assert.match(await put('laptop', { start: 'on' }), /may start sessions on it, while sf remote on stays on here\.\n$/);
  // On here without new sessions: said, since this machine then starts no session for anyone.
  savePolicy({ start: false });
  assert.match(await put('laptop', { start: 'on' }), /while sf remote on stays on here\. Other machines cannot start sessions here \(sf remote on allows it\)\.\n$/);
  savePolicy({ start: true });
  assert.deepEqual(loadPolicy().team, { ...yes, offer: '0ffe0000-0000-4000-8000-000000000002', commands: false, start: true });
  db = offered('laptop', HERE, { commands: false });
  assert.match(await put('laptop'), /Teammates can't send to it/);
  assert.equal(loadPolicy().team, undefined);
  savePolicy({ team: yes });
  db = offered('laptop', HERE, { team: null, team_id: null, commands: false });
  assert.match(await run(['rm', 'machine', 'laptop'], { team: 'acme' }, mine), /yours alone again/);
  assert.equal(loadPolicy().team, undefined);
  assert.equal(queued().length, 0);

  // Another of this person's machines: it gets the yes as a command made with their keys, and this machine's own policy is untouched.
  db = offered('mini', THERE, { start: true });
  const text = await put('mini', { commands: 'on', start: 'on' });
  assert.match(text, /mini is acme's now.*may send to, approve, stop and attach to its sessions and start sessions on it once mini has agreed, and while sf remote on stays on there\. mini should answer within seconds.*Its answer: sf replies/);
  assert.equal(loadPolicy().team, undefined);
  assert.equal(queued().length, 1);
  const trusted = await trustedMachines(mine.api, keys);
  const seenIds = new SeenIds(path.join(tmp, 'seen.json'));
  const opened = (row: any) => openCommand(keys, trusted, THERE, row, seenIds).command;
  assert.equal(queued()[0].sender_machine, HERE);
  assert.deepEqual(opened(queued()[0]), { kind: 'team', team: { ...yes, start: true } });
  assert.ok(!queued()[0].body.includes('acme'), 'encrypted like every command');
  assert.deepEqual(pendingSent().map((r) => [r.kind, r.machineName, r.command]), [['team', 'mini', queued()[0].id]]);
  // It returns once queued, and says how soon the machine gets it.
  const json = JSON.parse(await put('mini', { commands: 'on', start: 'on', json: true }));
  assert.equal(json.state, 'sent');
  assert.equal(json.message, queued()[1].id);
  assert.equal(json.expect.pickupSeconds, 60);
  // Out of the team: told to take nothing from teammates any more.
  db = offered('mini', THERE, { team: null, team_id: null, commands: false, offer: '0ffe0000-0000-4000-8000-000000000003' });
  assert.match(await run(['rm', 'machine', 'mini'], { team: 'acme' }, mine), /mini is yours alone again/);
  assert.deepEqual(opened(queued()[2]), { kind: 'team' });
  // And with nothing offered any more, the same.
  db = offered('mini', THERE, { commands: false });
  await put('mini');
  assert.deepEqual(opened(queued()[3]), { kind: 'team' });

  // A machine that takes no commands from this person's machines can't be asked: said, with what to run, and nothing is queued.
  db = offered('old-box', BARE);
  const bare = await put('old-box', { commands: 'on' });
  assert.match(bare, /Teammates can't send to, approve, stop and attach to its sessions yet: old-box takes no commands from your machines, so it could not be asked\. Run sf remote on there, then this command again; or run this command there\./);
  assert.equal(JSON.parse(await put('old-box', { commands: 'on', json: true })).state, 'not sent');
  db = offered('old-box', BARE, { team: null, team_id: null, commands: false });
  assert.match(await run(['rm', 'machine', 'old-box'], { team: 'acme' }, mine), /yours alone again/);
  assert.equal(queued().length, 4);
  for (const r of pendingSent()) forget(r.command);
});
