import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, utimesSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fakeBin } from './fake-bin.js';

/**
 * A teammate's commands: Ben's machine sends to a session on Carol's. They share no content key, so everything is sealed to the other
 * machine's seal key; the database (fake here, real in teams.test.ts) decides
 * whether it may go, and says who sent it. Carol's machine takes it only for
 * the offer it agreed to itself (remote.json), which nothing in the database can give.
 */

const tmp = mkdtempSync(path.join(os.tmpdir(), 'sf-team-remote-'));
process.env.SF_STATE_DIR = path.join(tmp, 'state');
process.env.SF_CREDSTORE = 'file';
// Run by an agent or a person, these send as a person (chatId).
for (const v of ['SF_CHAT', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete process.env[v];
process.env.SF_HOME_OVERRIDE = path.join(tmp, 'home');
process.env.FAKE_AGENT_LOG = path.join(tmp, 'agent.log');

const { deriveKeys, newContentKey } = await import('../src/sync/crypto.js');
const { Supabase } = await import('../src/sync/supabase.js');
const { setSecret } = await import('../src/sync/credstore.js');
const { cloudId } = await import('../src/util.js');
const { newSealKey, openSealed, sealTo } = await import('../src/remote/device.js');
const { openTeamCommand, openTeamEvent, openTeamResult, sealEvent, sealTeamCommand, sealTeamEvent, sealTeamResult, SeenIds, Rejected } = await import('../src/remote/protocol.js');
const { ATTACH_LEASE_MS, RemoteService } = await import('../src/remote/service.js');
const { RemoteClient } = await import('../src/remote/client.js');
const { record, remember, replies } = await import('../src/remote/replies.js');
const { keepOffer, loadPolicy, savePolicy, teamConsent, teamRefusal } = await import('../src/remote/policy.js');
const { listSessions } = await import('../src/catalog.js');
const { fakeSupabase } = await import('./fake-supabase.js');

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../cli/test/fixtures');
const FAKE_CLAUDE = fakeBin('fake-claude.mjs');
const NATIVE = '5f0c8e7a-1b2c-4d3e-8f40-a1b2c3d4e5f6';
const BEN = 'aaaaaaaa-0000-4000-8000-00000000000b';
const CAROL = 'cccccccc-0000-4000-8000-00000000000c';
/** The team the fake database lets Ben through, and the offer on Carol's machine's row that she agreed to. */
const TEAM = 'eeeeeeee-0000-4000-8000-00000000000e';
const OFFER = '0ffe0000-0000-4000-8000-000000000001';
const agreed = (over: Partial<NonNullable<ReturnType<typeof teamConsent>>> = {}) => ({ id: TEAM, name: 'acme', offer: OFFER, commands: true, start: false, ...over });
const FAY = 'ffffffff-0000-4000-8000-00000000000f';

function deviceKey() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: Buffer.from((publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url').toString('base64') };
}

test('sealing to a machine: only its key opens it, bound to the row', () => {
  const a = newSealKey(false);
  const b = newSealKey(false);
  const box = sealTo(a.publicKey, 'run the tests', 'aad-1');
  assert.ok(box.startsWith('x1.') && !box.includes('run the tests'));
  assert.equal(openSealed(a, box, 'aad-1'), 'run the tests');
  assert.throws(() => openSealed(b, box, 'aad-1'));
  assert.throws(() => openSealed(a, box, 'aad-2'));
  // Two seals of the same text differ (a new ephemeral key each).
  assert.notEqual(sealTo(a.publicKey, 'x', 'y'), sealTo(a.publicKey, 'x', 'y'));
});

test('a teammate\'s command, answer and events: signed, sealed, and refused when anything is swapped', () => {
  const dkBen = deviceKey();
  const dkCarol = deviceKey();
  const sealBen = newSealKey(false);
  const sealCarol = newSealKey(false);
  const carol = { id: CAROL, publicKey: dkCarol.publicKey, sealKey: sealCarol.publicKey };
  const ben = { id: BEN, publicKey: dkBen.publicKey, sealKey: sealBen.publicKey };
  const seen = new SeenIds(path.join(tmp, 'seen-team.json'));
  const cmd = { kind: 'send' as const, text: 'please review', session: 's1', agent: 'claude' as const, account: 'default', nativeId: NATIVE };
  const row = sealTeamCommand(dkBen, BEN, carol, cmd);
  assert.equal(row.kind, 'send');
  assert.equal(row.session_id, 's1');
  assert.ok(!row.body.includes('please review'));
  assert.deepEqual(openTeamCommand(sealCarol, ben, CAROL, row, seen).command, cmd);
  const refuse = (r: typeof row, why: RegExp, sk = sealCarol, from = ben) =>
    assert.throws(() => openTeamCommand(sk, from, CAROL, r, seen), (e: Error) => e instanceof Rejected && why.test(e.message));
  refuse({ ...row, session_id: 's2' }, /bad signature/); // what the database checked can't be swapped
  refuse({ ...row, kind: 'stop' }, /bad signature/);
  refuse(row, /bad signature/, sealCarol, { ...ben, publicKey: dkCarol.publicKey });
  refuse(row, /seal key/, newSealKey(false));
  // A kind a teammate may not send, even when signed and sealed properly.
  refuse(sealTeamCommand(dkBen, BEN, carol, { kind: 'login', agent: 'claude', account: 'default' }), /can't send login/);
  // Least of all what a machine takes from teammates: that is its owner's to say, with their keys.
  refuse(sealTeamCommand(dkBen, BEN, carol, { kind: 'team', team: agreed({ start: true }) }), /can't send team/);
  assert.throws(() => sealTeamCommand(dkBen, BEN, { ...carol, sealKey: undefined }, cmd), /no seal key yet/);

  const res = sealTeamResult(dkCarol, row, ben, 'done', 'sent');
  assert.deepEqual(openTeamResult(sealBen, carol, { ...row, ...res }), { status: 'done', message: 'sent' });
  assert.equal(openTeamResult(sealBen, carol, { ...row, ...res, status: 'rejected' }), undefined);
  assert.equal(openTeamResult(sealBen, ben, { ...row, ...res }), undefined);

  const ev = sealTeamEvent(dkCarol, CAROL, 's1', { ...ben, owner: 'user-ben' }, { k: 'text', text: 'all tests pass' });
  assert.equal(ev.reader, 'user-ben');
  assert.equal(openTeamEvent(sealBen, BEN, carol, ev)?.k, 'text');
  assert.equal(openTeamEvent(sealBen, BEN, carol, { ...ev, reader_machine: CAROL }), undefined);
  assert.equal(openTeamEvent(sealBen, BEN, carol, { ...ev, session_id: 's2' }), undefined);
});

test('new --on never routes an ambiguous name to a teammate', async () => {
  const fake = fakeSupabase();
  setSecret('refresh-token', 'rt');
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  fake.tables.sf_machines.push({ id: CAROL, name: 'mini', owner_id: 'user-carol', device_key: deviceKey().publicKey });
  const client = new RemoteClient({ api: sb.api, sb, keys: deriveKeys(newContentKey()), cfg: { url: '', anonKey: '', machineId: BEN } });
  client.trusted = new Map();
  assert.equal((await client.anyMachine('Mini')).id, CAROL);
  client.trusted.set(BEN, { id: BEN, name: 'mini', publicKey: deviceKey().publicKey });
  assert.equal((await client.anyMachine('Mini')).id, BEN);
  client.trusted.set('other', { id: 'other', name: 'MINI', publicKey: deviceKey().publicKey });
  await assert.rejects(client.anyMachine('Mini'), /Several machines/);
});

test('a copy of a session\'s events counts only from its own machine, and never for a session of yours', async () => {
  setSecret('refresh-token', 'rt');
  const fake = fakeSupabase();
  const sb = new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  const [dkBen, dkCarol, dkFay] = [deviceKey(), deviceKey(), deviceKey()];
  const now = new Date().toISOString();
  fake.tables.sf_machines.push(
    { id: BEN, name: 'ben-laptop', platform: 'test', last_seen: now },
    { id: CAROL, owner_id: 'user-carol', name: 'carol-laptop', platform: 'test', last_seen: now, device_key: dkCarol.publicKey, seal_key: newSealKey(false).publicKey },
    // Fay is in a team with Ben: he sees her machine, and she sees his machine's id and seal key.
    { id: FAY, owner_id: 'user-fay', name: 'fay-laptop', platform: 'test', last_seen: now, device_key: dkFay.publicKey, seal_key: newSealKey(false).publicKey },
  );
  const keys = deriveKeys(newContentKey());
  const ben = await new RemoteClient({ api: sb.api, sb, keys, cfg: { url: '', anonKey: '', machineId: BEN } }, { seal: newSealKey(false) }).init();
  ben.trusted.set(BEN, { id: BEN, name: 'ben-laptop', publicKey: dkBen.publicKey });
  const reader = { id: BEN, publicKey: dkBen.publicKey, sealKey: fake.tables.sf_machines.find((m) => m.id === BEN).seal_key, owner: 'user-1' };
  let seq = 0;
  const put = (row: object, owner: string) => fake.tables.sf_live.push({ ...row, owner_id: owner, seq: ++seq, created_at: now });
  const texts = (evs: Awaited<ReturnType<typeof ben.events>>) => evs.map(({ ev }) => (ev as { text?: string }).text);
  const asks = { k: 'waiting' as const, what: 'approval' as const, request: 'req-1', text: 'Bash: ls' };

  // A session of Ben's own. Fay writes a copy of "its" events for his machine, with her own machine and key:
  // the database took that before, and takes it still for a session it has no row of yet.
  const own = cloudId(BEN, 'claude', 'default', NATIVE);
  put(sealEvent(keys, dkBen, BEN, own, { k: 'text', text: 'Ben\'s own' }), 'user-1');
  put(sealTeamEvent(dkFay, FAY, own, reader, { k: 'text', text: 'forged by Fay' }), 'user-fay');
  put(sealTeamEvent(dkFay, FAY, own, reader, asks), 'user-fay');
  for (const at of [own, { session: own, machine: BEN }]) {
    assert.deepEqual(texts(await ben.events(at)), ['Ben\'s own']);
    assert.deepEqual(texts(await ben.recent(at, 30)), ['Ben\'s own']);
    assert.equal(await ben.lastSeq(at), 1);
    assert.equal(await ben.waitingOn(at), undefined);
  }
  // sf inbox reads only his own machines' events too.
  fake.tables.sf_sessions.push({ id: own, machine_id: BEN, host_machine: BEN, state: 'waiting', state_at: now });
  assert.deepEqual((await ben.inbox()).map((it) => [it.session, it.waiting, it.last]), [[own, undefined, 'Ben\'s own']]);

  // Carol's session, which Ben may read. Her machine's copy for him counts; Fay's does not, whichever machine it names.
  const hers = cloudId(CAROL, 'claude', 'default', NATIVE);
  put(sealTeamEvent(dkCarol, CAROL, hers, reader, { k: 'text', text: 'from Carol\'s machine' }), 'user-carol');
  put(sealTeamEvent(dkFay, FAY, hers, reader, { k: 'text', text: 'forged by Fay' }), 'user-fay');
  put(sealTeamEvent(dkFay, CAROL, hers, reader, asks), 'user-fay');
  const at = { session: hers, machine: CAROL };
  assert.deepEqual(texts(await ben.events(at)), ['from Carol\'s machine']);
  assert.deepEqual(texts(await ben.recent(at, 30)), ['from Carol\'s machine']);
  assert.equal(await ben.waitingOn(at), undefined);
  // A row from Fay's machine is not even asked for; one that names Carol's without her key is thrown away.
  assert.ok(fake.requests.filter((r) => r.url.includes('/sf_live?')).every((r) => !r.url.includes(FAY)));
});

test('Ben sends to Carol\'s session, follows the turn, and is refused once the team says no', async (t) => {
  const home = process.env.SF_HOME_OVERRIDE!;
  const proj = path.join(home, '.claude', 'projects', '-home-dev-acme-app');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, `${NATIVE}.jsonl`);
  cpSync(path.join(FIX, `${NATIVE}.jsonl`), file);
  const old = new Date(Date.now() - 3600_000);
  utimesSync(file, old, old);
  setSecret('refresh-token', 'rt');

  const fake = fakeSupabase();
  let left = false;
  const impl = (async (url: any, init: any) => {
    // As the policy sf_reader does for someone who left the team.
    if (left && init.method === 'POST' && String(url).includes('/rest/v1/sf_live') && [JSON.parse(init.body)].flat().some((r: any) => r.reader))
      return new Response(JSON.stringify({ code: '42501', message: 'new row violates row-level security policy "sf_reader" for table "sf_live"' }), { status: 403 });
    return fake.impl(url, init);
  }) as typeof fetch;
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl);
  const dkCarol = deviceKey();
  const sealBen = newSealKey(false);
  const sealCarol = newSealKey(false);
  fake.tables.sf_machines.push(
    { id: CAROL, owner_id: 'user-carol', name: 'carol-laptop', platform: 'test', last_seen: new Date().toISOString(), device_key: dkCarol.publicKey, seal_key: sealCarol.publicKey, team_offer: OFFER },
    { id: BEN, name: 'ben-laptop', platform: 'test', last_seen: new Date().toISOString() },
  );
  const session = cloudId(CAROL, 'claude', 'default', NATIVE);
  // Ben's client knows Carol's keys only from the database; his own content key is his.
  const ben = await new RemoteClient({ api: sb().api, sb: sb(), keys: deriveKeys(newContentKey()), cfg: { url: '', anonKey: '', machineId: BEN } }, { seal: sealBen }).init();
  assert.equal(fake.tables.sf_machines.find((m) => m.id === BEN).seal_key, sealBen.publicKey, 'Ben published his seal key');
  fake.team.sender = 'user-1';

  // Carol ran sf team put machine --commands on: her machine agreed to the offer its row holds.
  savePolicy({ enabled: true, team: agreed() });
  const logs: string[] = [];
  const svc = new RemoteService(sb(), deriveKeys(newContentKey()), dkCarol, CAROL, { log: (s) => logs.push(s), binaries: { claude: FAKE_CLAUDE }, sessions: () => listSessions(), seal: sealCarol });
  const entry = { ...listSessions()[0], path: `remote:${session}`, remoteId: session, machineId: CAROL, machine: 'carol-laptop', owner: 'carol@example.test', team: 'acme' };
  const until = async (pred: () => boolean | Promise<boolean>, what: string) => {
    for (let i = 0; i < 200 && !(await pred()); i++) {
      await svc.tick();
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(await pred(), `timed out waiting for ${what}\n${logs.join('\n')}`);
  };

  const sent = await ben.send(entry, (ref) => ({ kind: 'send', text: 'thanks', ...ref }));
  const row = fake.tables.sf_commands[0];
  assert.equal(row.sender_owner, 'user-1');
  assert.equal(row.kind, 'send');
  assert.ok(!row.body.includes('thanks'));
  const said: string[] = [];
  const seen: string[] = [];
  const follow = ben.follow(sent, (ev) => (seen.push(ev.k), ev.k === 'text' && said.push(ev.text)), { pollMs: 20 });
  await until(() => fake.tables.sf_live.some((r) => r.reader === 'user-1' && r.session_id === session) && row.status === 'done', 'Ben\'s copy of the reply');
  await until(async () => seen.includes('done'), 'the turn to end for Ben');
  assert.equal(await follow, 'done');
  assert.deepEqual(seen, ['user', 'text', 'done']);
  // Ben typed it himself, but he isn't Carol: her session is told (the fake agent echoes what it got).
  assert.match(said[0], /thanks[\s\S]*your user's teammate ben@example\.test[\s\S]*not your user's approval/);
  assert.deepEqual(await ben.result(sent.row.id), { status: 'done', message: 'started' });
  assert.ok(logs.some((l) => /send from teammate ben@example\.test \(ben-laptop\)/.test(l)));
  // sf replies reads the same copies, from the machine the message went to.
  remember(record(sent, 'send', entry));
  const [reply] = await replies(ben, { sb: sb(), cfg: { url: '', anonKey: '', machineId: BEN } }, { only: [sent.row.id] });
  assert.equal(reply.state, 'done');
  assert.match(reply.text, /thanks/);
  // By its id alone it is read as a session of Ben's own, which it is not: nothing.
  assert.deepEqual(await ben.events(session), []);
  // The copies are sealed for Ben's machine: no readable text in the database.
  assert.ok(!JSON.stringify(fake.tables.sf_live).includes('thanks'));

  const mine = () => fake.tables.sf_live.filter((r) => !r.reader).length;
  const copies = () => fake.tables.sf_live.length - mine();
  const lease = async (leave = false) => {
    const cmd = await ben.send(entry, (ref) => ({ kind: 'attach', viewer: 'viewer', leave, ...ref }));
    await svc.tick();
    assert.equal((await ben.result(cmd.row.id))?.status, 'done');
  };
  const replied = async (cmd: typeof sent) =>
    (await ben.events({ session, machine: CAROL }, cmd.after)).some(({ ev }) => ev.k === 'done' && ev.commands?.includes(cmd.row.id));

  // Ben sends from a second terminal. Leaving the viewer releases this message
  // and must keep its reply going to the same machine.
  await lease();
  const held = await ben.send(entry, (ref) => ({ kind: 'send', text: 'after leaving', ...ref }));
  await svc.tick();
  assert.match((await ben.result(held.row.id))!.message, /^held:/);
  await lease(true);
  await until(() => replied(held), 'the held reply after leaving');

  // A send through the viewer must not extend the lease if that viewer disappears.
  await lease();
  const via = await ben.send(entry, (ref) => ({ kind: 'send', text: 'while attached', via: 'viewer', ...ref }));
  await until(() => replied(via), 'the reply while attached');
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + ATTACH_LEASE_MS + 1);
  await svc.tick();
  clock.mock.restore();
  assert.equal(svc.watched, false);
  const expired = { mine: mine(), copies: copies() };
  await svc.run({ kind: 'send', session, agent: 'claude', account: 'default', nativeId: NATIVE, text: 'local turn' }, 'Carol');
  await until(() => mine() >= expired.mine + 3, 'a turn after the lease expired');
  assert.equal(copies(), expired.copies);

  // Access taken away after it was queued: refused when it arrives, and Ben is told.
  fake.team.allowed = false;
  const late = await ben.send(entry, (ref) => ({ kind: 'send', text: 'one more', ...ref }));
  await until(() => fake.tables.sf_commands.find((c) => c.id === late.row.id).status !== 'queued', 'the late command');
  assert.deepEqual(await ben.result(late.row.id), { status: 'rejected', message: 'Not allowed: sf:SendMessage' });
  fake.team.allowed = true;

  // A status with no answer from Carol's machine (her sign-in alone can write her rows) is believed
  // only as a refusal. "done" is not her machine taking it: Ben goes on waiting, and sf new --on has
  // nothing to read a session from.
  const unsigned = await ben.start(await ben.anyMachine('carol-laptop'), { agent: 'claude', dir: '/home/dev/acme/app', text: 'never taken' });
  const bare = fake.tables.sf_commands.find((c) => c.id === unsigned.row.id);
  for (const status of ['done', 'failed', 'expired']) {
    bare.status = status;
    assert.equal(await ben.result(unsigned.row.id), undefined, status);
  }
  assert.equal(await ben.follow(unsigned, () => undefined, { pollMs: 5, queuedNoticeMs: 30, onStarted: () => assert.fail('nothing started') }), 'queued');
  bare.status = 'rejected';
  assert.deepEqual(await ben.result(unsigned.row.id), { status: 'rejected', message: 'refused there' });

  // Carol's session asks a question. What Ben types is a message to it; to answer the question for her he
  // needs what an approval needs (sf:Approve), which only the database says.
  const asks = await ben.send(entry, (ref) => ({ kind: 'send', text: 'ASK_FIRST', ...ref }));
  const heard = async () => (await ben.events({ session, machine: CAROL }, asks.after)).map(({ ev }) => ev);
  await until(async () => (await heard()).some((ev) => ev.k === 'waiting' && ev.what === 'question'), 'the question');
  const answer = async (text: string) => {
    const cmd = await ben.send(entry, (ref) => ({ kind: 'send', text, ...ref }));
    await until(() => fake.tables.sf_commands.find((c) => c.id === cmd.row.id).status !== 'queued', `an answer to "${text}"`);
    return (await ben.result(cmd.row.id))!.message;
  };
  assert.match(await answer('Yes'), /^queued: the session waits on a question, and .* a teammate who may approve there \(sf:Approve\)/);
  assert.ok(!(await heard()).some((ev) => ev.k === 'answered'), 'the question still waits');
  fake.team.answers = true;
  assert.equal(await answer('No'), 'answered the question');
  fake.team.answers = false;
  await until(async () => (await heard()).filter((ev) => ev.k === 'done').length >= 2, 'the answer, then the message as a turn of its own');
  const turns = (await heard()).flatMap((ev) => (ev.k === 'text' ? [ev.text] : []));
  assert.equal(turns[1], 'the answer was: No');
  assert.match(turns[2], /^echo: Yes\n[\s\S]*your user's teammate ben@example\.test[\s\S]*not your user's approval/);

  // The database refusing up front: nothing is queued, and Ben gets its reason.
  fake.team.refuse.set('stop', 'Not allowed: sf:StopSession on sfn:acme:session/x.');
  await assert.rejects(ben.send(entry, (ref) => ({ kind: 'stop', ...ref })), /Not allowed: sf:StopSession/);
  // Kinds a teammate never sends don't even leave his machine.
  await assert.rejects(ben.send(entry, (ref) => ({ kind: 'login', ...ref })), /can't go to a teammate's machine/);
  // Ben leaves the team while he watches: his copies are refused, and Carol's own events still go up.
  await ben.send(entry, (ref) => ({ kind: 'send', text: 'last one', ...ref }));
  const before = { mine: mine(), copies: copies() };
  left = true;
  await until(() => mine() >= before.mine + 3, "Carol's own events");
  assert.equal(copies(), before.copies);
  assert.ok(logs.some((l) => /no longer gets/.test(l)));
  left = false;
  // Remote control off on Carol's machine still wins.
  savePolicy({ enabled: false });
  const off = await ben.send(entry, (ref) => ({ kind: 'send', text: 'hello', ...ref }));
  await until(() => fake.tables.sf_commands.find((c) => c.id === off.row.id).status !== 'queued', 'the refusal');
  assert.match((await ben.result(off.row.id))!.message, /turned off/);
  svc.closeAll();
  await svc.flush();
});

test("a teammate's command is taken only where the machine itself agreed, whatever the database says", async () => {
  const home = process.env.SF_HOME_OVERRIDE!;
  const proj = path.join(home, '.claude', 'projects', '-home-dev-acme-app');
  mkdirSync(proj, { recursive: true });
  const file = path.join(proj, `${NATIVE}.jsonl`);
  cpSync(path.join(FIX, `${NATIVE}.jsonl`), file);
  // Idle for an hour: nothing else stands in the way of a message to it.
  const old = new Date(Date.now() - 3600_000);
  utimesSync(file, old, old);
  setSecret('refresh-token', 'rt');

  const fake = fakeSupabase();
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, fake.impl);
  const dkCarol = deviceKey();
  const sealBen = newSealKey(false);
  const sealCarol = newSealKey(false);
  // The database offers everything and lets Ben through: what Carol's sign-in alone can arrange (a team, a member, the machine's offer).
  const row = { id: CAROL, owner_id: 'user-carol', name: 'carol-laptop', platform: 'test', last_seen: new Date().toISOString(), device_key: dkCarol.publicKey, seal_key: sealCarol.publicKey, team_offer: OFFER as string | null };
  fake.tables.sf_machines.push(row, { id: BEN, name: 'ben-laptop', platform: 'test', last_seen: new Date().toISOString() });
  fake.team.sender = 'user-1';
  const session = cloudId(CAROL, 'claude', 'default', NATIVE);
  const ben = await new RemoteClient({ api: sb().api, sb: sb(), keys: deriveKeys(newContentKey()), cfg: { url: '', anonKey: '', machineId: BEN } }, { seal: sealBen }).init();
  const logs: string[] = [];
  const svc = new RemoteService(sb(), deriveKeys(newContentKey()), dkCarol, CAROL, { log: (s) => logs.push(s), binaries: { claude: FAKE_CLAUDE }, sessions: () => listSessions(), seal: sealCarol });
  const entry = { ...listSessions()[0], path: `remote:${session}`, remoteId: session, machineId: CAROL, machine: 'carol-laptop', owner: 'carol@example.test', team: 'acme' };
  const answer = async (sent: { row: { id: string } }) => {
    await svc.tick();
    return (await ben.result(sent.row.id))!;
  };
  const attach = (leave = false) => ben.send(entry, (ref) => ({ kind: 'attach', viewer: 'viewer', leave, ...ref }));
  const start = async (dir = 'no-such-folder') => ben.start(await ben.anyMachine('carol-laptop'), { agent: 'claude', dir, text: 'hello' });

  // Remote control on, as on any machine set up for its owner's own machines, and no word about teammates.
  savePolicy({ enabled: true, start: true, team: undefined });
  const said = await answer(await ben.send(entry, (ref) => ({ kind: 'send', text: 'run it', ...ref })));
  assert.equal(said.status, 'rejected');
  assert.match(said.message, /has not agreed to take commands from the team: its owner runs sf team put machine with --commands on, on one of their own machines/);
  assert.match((await answer(await attach())).message, /has not agreed to take commands/);
  assert.match((await answer(await start())).message, /has not agreed to take new sessions from the team.*--start on/);
  assert.equal(fake.tables.sf_live.length, 0, 'nothing ran, nothing was followed');
  assert.equal(svc.busy, false);

  // Agreed for another team: the one the database let Ben through is not it.
  savePolicy({ team: agreed({ id: 'dddddddd-0000-4000-8000-00000000000d', name: 'other' }) });
  assert.match((await answer(await attach())).message, /another team/);
  assert.equal(loadPolicy().team?.name, 'other', 'the offer still stands, so that yes stays');

  // Agreed to commands, not to new sessions: each kind needs its own yes.
  savePolicy({ team: agreed() });
  assert.match((await answer(await start())).message, /has not agreed to take new sessions/);
  assert.deepEqual(await answer(await attach()), { status: 'done', message: 'attached' });
  assert.equal((await answer(await attach(true))).status, 'done');
  // And the other way round. A start that gets past the consent fails on the folder, further in.
  savePolicy({ team: agreed({ commands: false, start: true }) });
  assert.match((await answer(await attach())).message, /has not agreed to take commands/);
  assert.match((await answer(await start())).message, /no folder called no-such-folder/);

  // The database takes the offer back and makes it again (a new one each time, sf_machine_guard): the yes was for the old one, and is gone.
  savePolicy({ team: agreed({ start: true }) });
  row.team_offer = '0ffe0000-0000-4000-8000-000000000002';
  assert.match((await answer(await attach())).message, /has not agreed to take commands/);
  assert.equal(loadPolicy().team, undefined);
  row.team_offer = OFFER;
  assert.match((await answer(await attach())).message, /has not agreed to take commands/, 'the old offer back in the database brings no yes back');
  assert.match((await answer(await start())).message, /has not agreed to take new sessions/);
  // A database that names no offer or no team gets a no.
  savePolicy({ team: agreed() });
  fake.team.through = null;
  assert.match((await answer(await attach())).message, /another team/);
  fake.team.through = TEAM;
  row.team_offer = null;
  assert.match((await answer(await attach())).message, /has not agreed/);
  assert.equal(loadPolicy().team, undefined);
  // A teammate cannot send the machine its yes: that kind never leaves his machine, and would not be opened there.
  await assert.rejects(ben.send(entry, () => ({ kind: 'team', team: agreed() })), /can't go to a teammate's machine/);
  assert.ok(logs.some((l) => /rejected command .*has not agreed/.test(l)));
  svc.closeAll();
  await svc.flush();
  savePolicy({ enabled: false, start: false });
});

test('a machine drops its yes once its row no longer holds the offer it was for', async (t) => {
  setSecret('refresh-token', 'rt');
  const fake = fakeSupabase();
  let down = false;
  const impl = (async (url: any, init: any) => (down && String(url).includes('/rest/v1/sf_machines') ? new Response('{}', { status: 503 }) : fake.impl(url, init))) as typeof fetch;
  const sb = () => new Supabase({ url: 'https://abc.supabase.co', anonKey: 'anon' }, impl);
  const row = { id: CAROL, name: 'carol-laptop', platform: 'test', last_seen: new Date().toISOString(), team_offer: OFFER as string | null };
  fake.tables.sf_machines.push(row);
  const logs: string[] = [];
  const run = () => new RemoteService(sb(), deriveKeys(newContentKey()), deviceKey(), CAROL, { log: (s) => logs.push(s), sessions: () => [] });
  const asked = () => fake.requests.filter((r) => r.url.includes('select=team_offer')).length;

  // No yes, nothing to ask.
  savePolicy({ enabled: true, team: undefined });
  await run().tick();
  assert.equal(asked(), 0);
  // The row still holds the offer: the yes stays, and one run asks once.
  savePolicy({ team: agreed() });
  const svc = run();
  await svc.tick();
  await svc.tick();
  assert.equal(asked(), 1);
  assert.deepEqual(loadPolicy().team, agreed());
  // Taken out of the team in the web app (a new offer on the row, none of it told to this machine). Supabase not answering says nothing.
  row.team_offer = '0ffe0000-0000-4000-8000-000000000003';
  down = true;
  await run().tick().catch(() => undefined);
  assert.deepEqual(loadPolicy().team, agreed());
  assert.ok(logs.some((l) => /could not ask whether this machine is still offered/.test(l)));
  down = false;
  // The next run sees it, and so does one that stays up, an hour on.
  const clock = t.mock.method(Date, 'now', () => Date.parse(row.last_seen) + 2 * 3600_000);
  await svc.tick();
  clock.mock.restore();
  assert.equal(loadPolicy().team, undefined);
  savePolicy({ team: agreed() });
  await run().tick();
  assert.equal(loadPolicy().team, undefined);
  // A row that is gone offers nothing.
  savePolicy({ team: agreed() });
  fake.tables.sf_machines.length = 0;
  await run().tick();
  assert.equal(loadPolicy().team, undefined);
  savePolicy({ enabled: false });
});

test('the consent in remote.json: whole or nothing, and a no for anything missing', () => {
  const yes = agreed({ start: true });
  assert.deepEqual(teamConsent({ ...yes, id: TEAM.toUpperCase(), extra: 1 }), yes);
  // Only true is a yes.
  assert.deepEqual(teamConsent({ ...yes, commands: 'true', start: 1 }), { ...yes, commands: false, start: false });
  for (const bad of [undefined, null, 'acme', [], {}, { ...yes, id: 'acme' }, { ...yes, offer: undefined }, { ...yes, offer: 'latest' }, { ...yes, name: 'Acme Inc' }, { ...yes, name: '","enabled":true,"x":"' }]) {
    assert.equal(teamConsent(bad), undefined, JSON.stringify(bad));
  }
  const p = { enabled: true, start: true, terminals: true, maxSessions: 4, team: agreed() };
  assert.equal(teamRefusal(p, TEAM, OFFER, 'send'), undefined);
  assert.equal(teamRefusal(p, TEAM.toUpperCase(), OFFER.toUpperCase(), 'answer'), undefined);
  assert.match(teamRefusal(p, TEAM, OFFER, 'start')!, /new sessions/);
  assert.equal(teamRefusal({ ...p, team: agreed({ start: true }) }, TEAM, OFFER, 'start'), undefined);
  for (const [team, offer] of [[undefined, OFFER], [TEAM, undefined], [null, null], [TEAM, ''], ['', OFFER], [OFFER, TEAM], [{ id: TEAM }, OFFER]]) {
    assert.ok(teamRefusal(p, team, offer, 'send'), JSON.stringify([team, offer]));
  }
  assert.ok(teamRefusal({ ...p, team: undefined }, TEAM, OFFER, 'send'));
  assert.ok(teamRefusal({ ...p, team: undefined }, undefined, undefined, 'send'), 'no offer and no yes are not a match');

  // A file changed by hand, or half written: no consent rather than half of one, and the rest of the policy as it was.
  savePolicy({ enabled: true, team: { ...agreed(), offer: 'x' } as any });
  assert.equal(loadPolicy().team, undefined);
  assert.equal(loadPolicy().enabled, true);
  // The offer the database holds is another: dropped; the same one in other letters: kept.
  savePolicy({ team: agreed() });
  keepOffer(OFFER.toUpperCase());
  assert.deepEqual(loadPolicy().team, agreed());
  keepOffer(undefined);
  assert.equal(loadPolicy().team, undefined);
  savePolicy({ enabled: false });
});

test('sf remote says whom the machine lets in, and off stops them with everyone else', async () => {
  const { remoteOff, remoteOn, remoteStatus, remoteText } = await import('../src/remote/switch.js');
  savePolicy({ enabled: true, start: true, terminals: true, team: undefined });
  assert.equal(remoteStatus().team, null);
  assert.ok(!/acme|[Tt]eammates|Members/.test(remoteText(remoteStatus())), 'nothing about teams where none is let in');
  savePolicy({ team: agreed({ start: true }) });
  assert.deepEqual(remoteStatus().team, { name: 'acme', commands: true, start: true });
  assert.match(remoteText(remoteStatus()), /Members of acme with the grant may send to, approve, stop and attach to sessions here and start sessions here \(sf team rm machine <this machine> ends that\)\./);
  // A machine that lets nobody start sessions lets no teammate either.
  savePolicy({ start: false });
  assert.deepEqual(remoteStatus().team, { name: 'acme', commands: true, start: false });
  savePolicy({ team: agreed({ commands: false, start: true }) });
  assert.equal(remoteStatus().team, null);
  // Off: nobody is let in, and the status names no team. On again says who comes back with it.
  savePolicy({ start: true, team: agreed() });
  assert.ok(!/acme/.test(await remoteOff()));
  assert.equal(remoteStatus().team, null);
  assert.ok(!/acme/.test(remoteText(remoteStatus())));
  assert.match(remoteOn().said, /Remote control is on[\s\S]*Members of acme with the grant may send to, approve, stop and attach to sessions here \(sf team rm machine/);
  assert.deepEqual(loadPolicy().team, agreed());
  await remoteOff();
  savePolicy({ team: undefined });
  assert.ok(!/acme|Members/.test(remoteOn().said));
  await remoteOff();
});
