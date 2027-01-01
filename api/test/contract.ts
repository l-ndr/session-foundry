import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { API, MAX_REQUEST, missing, OPEN, OPTIONAL, REQUIRED, refusalOf, STATUS } from '../groups.js';
import type { ApiError, Discovery, Message, Operation, Operations, SignIn, StoreSession } from '../types.js';
import { misfits, named, shapes } from './schema.js';

/**
 * What every provider has to pass: the contract as a test, against an address. It checks each answer against
 * openapi.json, and what the document can only say in words: that nobody reaches what is another's, that a call
 * sent again changes nothing, that no reader is shown a session before its content. Rows are made up, with new
 * ids, so it can run against a provider that has others; it leaves them there, and removes its own machines.
 */
export interface Provider {
  address: string;
  /** Two people who share nothing. */
  first: SignIn;
  second: SignIn;
  /** Two more sign-ins of the first: this test ends both. */
  ending: SignIn;
  other: SignIn;
  /** An access token of the first person's that has run out, where one can be made. */
  expired?: string;
  close?(): Promise<void>;
}

type Failure = ApiError & { status: number };
const p1 = (o: object) => `p1.${JSON.stringify(o)}`;
const said = (seq: number, text: string): Message => ({ seq, body: p1({ role: seq % 2 ? 'assistant' : 'user', text }) });
const MADE = '2026-01-02T03:04:05.000Z';

export function contract(name: string, open: () => Promise<Provider>) {
  let p: Provider;
  let found: Discovery;
  /** The first person's machine, and the second's. */
  const [here, there] = [randomUUID(), randomUUID()];
  const run = randomUUID().slice(0, 8);
  const id = (s: string) => `${here}:claude:work:${run}-${s}`;
  const it = (what: string, fn: () => Promise<void>) => test(`${name}: ${what}`, fn);

  /** One call as sf makes it, by the way discovery gives for it. */
  async function raw(op: string, body: string, token?: string, headers: Record<string, string> = {}) {
    const way = found.routes?.find((r) => r.operations.includes(op));
    return fetch(`${way?.base ?? found.base}${op}`, {
      method: 'POST', redirect: 'manual', body,
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip', ...way?.headers, ...(token && { authorization: `Bearer ${token}` }), ...headers },
    });
  }
  async function refusal(res: Response): Promise<Failure> {
    const body: any = await res.json();
    const said = refusalOf(res.status, body);
    assert.ok(said, `HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
    assert.ok(res.status === STATUS[said.code] || (said.code === 'busy' && res.status === 503), `${said.code} came with ${res.status}`);
    // Only what refuses a token may stand in front of the provider and use its own words.
    if (said.code !== 'signed_out') assert.deepEqual(misfits(body, named('ApiError')), [], JSON.stringify(body).slice(0, 300));
    return { code: said.code, message: said.message ?? '', status: res.status };
  }
  async function ask<K extends Operation>(op: K, body: Operations[K][0], who: SignIn = p.first): Promise<Operations[K][1]> {
    assert.deepEqual(misfits(body, shapes(op).in), [], `this test asks ${op} wrongly`);
    const res = await raw(op, JSON.stringify(body), who.access_token);
    if (res.status !== 200) assert.fail(`${op}: ${JSON.stringify(await refusal(res))}`);
    const out: any = await res.json();
    assert.deepEqual(misfits(out, shapes(op).out), [], op);
    return out;
  }
  async function refused<K extends Operation>(op: K, body: Operations[K][0], who: SignIn = p.first): Promise<ApiError['code']> {
    const res = await raw(op, JSON.stringify(body), who.access_token);
    assert.notEqual(res.status, 200, `${op} was not refused`);
    return (await refusal(res)).code;
  }

  const session = (key: string, rows: Partial<StoreSession> = {}, record: object = {}): StoreSession => ({
    record: {
      id: id(key), machine_id: here, agent: 'claude', account: 'work', native_id: `${run}-${key}`, meta: p1({ title: `Made up ${key}`, cwd: '/home/me/code/api' }),
      line_count: 4, size_bytes: 100, created_at: MADE, updated_at: MADE, ...record,
    },
    ...rows,
  });
  const write = async (...sessions: StoreSession[]) => {
    const out = await ask('store_write', { sessions });
    assert.deepEqual(out.failed, []);
    assert.equal(out.saved, sessions.length);
  };
  const seqs = async (key: string, what: 'messages' | 'steps' = 'messages') => {
    const out: number[] = [];
    let next: string | undefined;
    do {
      const got: Operations['store_read'][1] = await ask('store_read', { id: id(key), what, ...(next && { next }) });
      out.push(...got.rows.map((r) => r.seq));
      next = got.next;
    } while (next);
    return out;
  };
  const record = async (key: string, who?: SignIn) => (await ask('ls', { ids: [id(key)] }, who)).sessions[0];

  before(async () => {
    p = await open();
    const res = await fetch(`${p.address}/.well-known/session-foundry.json`, { redirect: 'manual' });
    assert.equal(res.status, 200, 'the address says what is there, to anyone');
    found = (await res.json()) as Discovery;
    await ask('machines_save', { id: here, name: `here-${run}`, platform: 'linux-x64' });
    await ask('machines_save', { id: there, name: `there-${run}`, platform: 'linux-x64' }, p.second);
  });
  after(() => p?.close?.());

  it('says what it is, with every required operation and only whole groups', async () => {
    assert.deepEqual(misfits(found, named('Discovery')), []);
    assert.equal(found.api, API);
    for (const { base } of [found, ...(found.routes ?? [])]) {
      assert.match(base, /[/_]$/, 'the name of an operation comes right after it');
      assert.equal(new URL(base).origin, new URL(p.address).origin, 'the token goes to the site of the address alone');
    }
    assert.deepEqual(REQUIRED.filter((op) => !found.operations.includes(op)), []);
    assert.deepEqual(missing(found.operations).filter((g) => !g.none), []);
    const known: string[] = [...REQUIRED, ...Object.values(OPTIONAL).flat()];
    assert.deepEqual(found.operations.filter((op) => !known.includes(op)), []);
    for (const way of [found, ...(found.routes ?? [])]) {
      assert.equal(new URL(way.base).origin, new URL(p.address).origin, 'sf sends its token to no other site');
      assert.deepEqual(way.operations.filter((op) => !found.operations.includes(op)), []);
    }
  });

  it('answers nobody who is not signed in', async () => {
    for (const op of found.operations.filter((o) => !OPEN.includes(o as Operation) && !Object.values(OPTIONAL['tools for agents']).includes(o as any))) {
      for (const token of [undefined, 'made-up', 'eyJhbGciOiJIUzI1NiJ9.e30.bm8', p.expired]) assert.equal((await refusal(await raw(op, '{}', token))).code, 'signed_out', op);
    }
  });

  it('refuses what it cannot read, what is too large and what it does not have', async () => {
    const at = p.first.access_token;
    // What is no JSON may be refused before the provider sees it, in other words. sf sends none.
    assert.equal((await raw('ls', '{', at)).status, 400);
    assert.equal((await refusal(await raw('beat', '{}', at))).code, 'invalid');
    assert.equal((await refusal(await raw('beat', JSON.stringify({ machine: here, pad: 'x'.repeat(MAX_REQUEST) }), at))).code, 'too_large');
    assert.equal((await refusal(await fetch(`${found.base}no_such_operation`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${at}` } }))).code, 'unsupported');
    assert.equal(await refused('store_write', { sessions: Array.from({ length: 51 }, (_, i) => session(`many-${i}`)) }), 'invalid');
  });

  it('leaves out of account what it does not know, and gives a trace back', async () => {
    const traceparent = `00-${randomUUID().replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 16)}-01`;
    const res = await raw('beat', JSON.stringify({ machine: here, from_a_later_sf: { a: 1 } }), p.first.access_token, { traceparent });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('traceparent'), traceparent);
  });

  it('keeps machines: fields, revisions, and only a person\'s own', async () => {
    const [m] = (await ask('machines', { ids: [here] })).machines;
    assert.equal(m.name, `here-${run}`);
    const { revision } = await ask('machines_save', { id: here, name_tag: 'tag', revision: m.revision });
    assert.equal(await refused('machines_save', { id: here, name_tag: 'late', revision: m.revision }), 'conflict');
    const [again] = (await ask('machines', { ids: [here], fields: ['name_tag', 'revision'] })).machines;
    assert.deepEqual(again, { id: here, name_tag: 'tag', revision }, 'only what was asked for');
    assert.deepEqual((await ask('machines', { ids: [here], whose: 'all' }, p.second)).machines, []);
    assert.equal(await refused('machines_save', { id: here, name: 'taken' }, p.second), 'not_found');
    assert.equal(await refused('beat', { machine: here }, p.second), 'not_found');
  });

  it('takes the heartbeat by its own clock', async () => {
    const had = (await ask('machines', { ids: [here] })).machines[0];
    assert.ok(Math.abs(Date.parse((await ask('beat', { machine: here })).now) - Date.now()) < 300_000);
    assert.equal((await ask('machines', { ids: [here] })).machines[0].last_seen, had.last_seen, 'without load it is no heartbeat');
    await ask('beat', { machine: here, load: { cpus: 8, load1: 1.5, mem_free_pct: 40 } });
    const got = (await ask('machines', { ids: [here] })).machines[0];
    assert.deepEqual([got.cpus, got.load1, got.mem_free_pct], [8, 1.5, 40]);
    assert.ok(Date.parse(got.last_seen!) > Date.parse(had.last_seen!));
    assert.equal(got.revision, had.revision, 'a heartbeat makes nobody\'s change stale');
  });

  it('saves sessions with what was said, and the same call again changes nothing', async () => {
    const one = session('one', { messages: [said(2, 'the blue teapot'), said(3, 'found it')], steps: [{ seq: 5, turn: 1, body: p1([{ kind: 'tool' }]) }] });
    await write(one, session('two', { messages: [said(2, 'something else')] }));
    const had = await record('one');
    assert.deepEqual([had.line_count, had.native_id, had.meta], [4, `${run}-one`, one.record.meta]);
    assert.ok(had.synced_at);
    await write(one);
    assert.deepEqual({ ...(await record('one')), synced_at: 0 }, { ...had, synced_at: 0 });
    assert.deepEqual((await ask('store_read', { id: id('one'), what: 'messages' })).rows, one.messages);
    assert.deepEqual((await ask('store_read', { id: id('one'), what: 'steps' })).rows, one.steps);
    await write(session('one', { messages: [said(3, 'found it, twice'), said(4, 'thanks')] }));
    assert.deepEqual(await seqs('one'), [2, 3, 4], 'without `replace`, rows are added and changed');
    assert.deepEqual((await ask('store_read', { id: id('one'), what: 'messages', order: 'newest', limit: 2 })).rows.map((r) => r.seq), [4, 3]);
    assert.deepEqual(await seqs('one', 'steps'), [5]);
  });

  it('replaces exactly the range that is named, a reply dropped in the middle too', async () => {
    await write(session('edited', { messages: [2, 3, 4, 5, 6, 7].map((n) => said(n, `m${n}`)), steps: [1, 4, 9].map((seq) => ({ seq, turn: 1, body: 'p1.[]' })) }));
    const edit = session('edited', { messages: [2, 4, 5].map((n) => said(n, `m${n}`)), steps: [{ seq: 4, turn: 2, body: 'p1.[]' }], replace: { messages: { from: 0, to: 6 }, steps: { from: 2 } } });
    for (let i = 0; i < 2; i++) {
      await write(edit);
      assert.deepEqual(await seqs('edited'), [2, 4, 5, 6, 7]);
      assert.deepEqual(await seqs('edited', 'steps'), [1, 4]);
    }
    await write(session('edited', { messages: [], replace: { messages: { from: 5 } } }));
    assert.deepEqual(await seqs('edited'), [2, 4]);
  });

  it('takes a session over 2 MB in parts, and says that it is all there only with the last', async () => {
    const many = Array.from({ length: 60 }, (_, i) => said(i, `${i} `.padEnd(50_000, 'long ')));
    const parts = [0, 20, 40].map((from) => session('long', {
      messages: many.slice(from, from + 20), replace: { messages: { from, ...(from < 40 && { to: from + 20 }) }, ...(from === 0 && { steps: { from: 0 } }) }, partial: from < 40,
    }));
    assert.ok(Buffer.byteLength(JSON.stringify(parts)) > MAX_REQUEST);
    for (const part of parts) {
      await write(part);
      await write(part);
      const row = await record('long');
      assert.equal(Boolean(row.line_count), !part.partial);
      assert.equal(Boolean(row.synced_at), !part.partial);
    }
    assert.deepEqual(await seqs('long'), many.map((m) => m.seq), 'an answer over 1 MB goes on with `next`');
    // Read again from the start: one that was all there stays as it was for readers until the last part.
    const had = await record('long');
    await write({ ...parts[0], record: { ...parts[0].record, line_count: 99 } });
    assert.deepEqual(await record('long'), had);
  });

  it('saves the rest of a batch when one session fails, and names that one', async () => {
    const bad = session('bad', {}, { machine_id: there });
    const out = await ask('store_write', { sessions: [session('good-1', { messages: [said(2, 'a')] }), bad, session('good-2', { messages: [said(2, 'b')] })] });
    assert.equal(out.saved, 2);
    assert.deepEqual(out.failed.map((f) => f.id), [id('bad')]);
    assert.ok(out.failed[0].message);
    assert.deepEqual(await seqs('good-2'), [2]);
    assert.equal(await record('bad'), undefined);
  });

  it('lists by id, by filter and in parts, with only the fields asked for', async () => {
    const all = Array.from({ length: 1040 }, (_, i) => session(`n${String(i).padStart(4, '0')}`, {}, { agent: 'codex', account: run }));
    for (let i = 0; i < all.length; i += 50) await write(...all.slice(i, i + 50));
    const got: string[] = [];
    let next: string | undefined;
    do {
      const part: Operations['ls'][1] = await ask('ls', { account: run, fields: ['agent'], ...(next && { next }) });
      assert.ok(part.sessions.length <= 1000);
      assert.deepEqual(Object.keys(part.sessions[0]).sort(), ['agent', 'id']);
      got.push(...part.sessions.map((s) => s.id));
      next = part.next;
    } while (next);
    assert.deepEqual([...got].sort(), all.map((s) => s.record.id), 'each once');
    assert.equal((await ask('ls', { account: run, limit: 3 })).sessions.length, 3);
    const first = await ask('ls', { account: run, order: 'updated', page: 2 });
    const second = await ask('ls', { account: run, order: 'updated', page: 2, next: first.next });
    assert.equal(new Set([...first.sessions, ...second.sessions].map((s) => s.id)).size, 4, 'a page at a time, and the list goes on');
    assert.deepEqual((await ask('ls', { account: run, not_machine: here })).sessions, []);
    assert.deepEqual((await ask('ls', { ids: [id('one')], agent: 'codex' })).sessions, [], 'every filter has to fit');
  });

  it('lists what is at work and what waits for its person', async () => {
    const [then, since, later] = ['2026-01-02T03:00:00.000Z', '2026-01-02T03:30:00.000Z', '2026-01-02T04:00:00.000Z'];
    await write(session('moves', {}, { account: `${run}-now`, progress: 'p1.{"last":"npm test"}', progress_at: later }),
      session('runs', {}, { account: `${run}-now`, state: 'running', state_at: later }),
      session('ended', {}, { account: `${run}-now`, state: 'idle', state_at: later, progress: 'p1.{"needs":"Shall I push?"}', progress_at: then }));
    const found = async (q: Operations['ls'][0]) => (await ask('ls', { account: `${run}-now`, fields: ['agent'], ...q })).sessions.map((s) => s.id).sort();
    assert.deepEqual(await found({ moved_since: since }), [id('moves'), id('runs')]);
    assert.deepEqual(await found({ needs: true }), [id('ended')]);
    assert.deepEqual(await found({ native_id: `${run}-runs` }), [id('runs')]);
  });

  it('changes a record alone, and only one that is there', async () => {
    const out = await ask('sessions_save', { sessions: [{ id: id('one'), state: 'waiting', state_at: MADE, host_machine: here }, { id: id('none'), state: 'idle' }] });
    assert.equal(out.saved, 1);
    assert.deepEqual(out.failed.map((f) => [f.id, f.code]), [[id('none'), 'not_found']]);
    const row = await record('one');
    assert.deepEqual([row.state, row.native_id], ['waiting', `${run}-one`]);
    assert.deepEqual((await ask('ls', { ids: [id('one'), id('two')], states: ['waiting'] })).sessions.map((s) => s.id), [id('one')]);
    await ask('beat', { machine: here, progress: [{ id: id('one'), progress: 'p1.{}', progress_at: MADE }] });
    await ask('beat', { machine: here, progress: [{ id: id('one'), progress_at: null }] });
    const after = await record('one');
    assert.deepEqual([after.progress, after.progress_at ?? null], ['p1.{}', null], 'what is left out stays, null empties');
  });

  it('moves sessions to the trash and back', async () => {
    for (let i = 0; i < 2; i++) assert.deepEqual(await ask('rm', { ids: [id('two'), id('none')] }), { ids: [id('two')] }, 'the same answer when sent again');
    assert.equal(await record('two'), undefined);
    assert.equal((await ask('ls', { ids: [id('two')], deleted: true })).sessions.length, 1);
    assert.deepEqual(await ask('restore', { ids: [id('two')] }), { ids: [id('two')] });
    assert.ok(await record('two'));
  });

  it('takes transcript files off a record in two steps', async () => {
    const files = 'p1.["000000-aa"]';
    await write(session('stored', {}, { chunks: files, meta: p1({ local: true }) }));
    const q = { id: id('stored'), expected: files };
    assert.deepEqual(await ask('sync_prune', { ...q, expected: 'p1.[]', finished: false }), { changed: false });
    assert.deepEqual(await ask('sync_prune', { ...q, finished: false }), { changed: true });
    const row = await record('stored');
    assert.deepEqual([row.chunks ?? null, row.prune_chunks], [null, files]);
    assert.deepEqual((await ask('ls', { ids: [id('one'), id('stored')], stored: true })).sessions.map((s) => s.id), [id('stored')]);
    assert.deepEqual(await ask('sync_prune', { ...q, finished: true }), { changed: true });
    assert.deepEqual((await ask('ls', { ids: [id('stored')], stored: true })).sessions, []);
  });

  it('finds what was said', async () => {
    const { hits } = await ask('store_search', { text: 'teapot' });
    assert.ok(hits.some((h) => h.session_id === id('one') && h.seq === 2), JSON.stringify(hits));
    assert.ok(!(await ask('store_search', { text: 'teapot' }, p.second)).hits.some((h) => h.session_id === id('one')));
    assert.equal(await refused('store_search', { text: 'x'.repeat(1001) }), 'invalid');
  });

  it('shows and gives nobody what is another person\'s', async () => {
    const ids = [id('one')];
    assert.equal(await refused('store_read', { id: ids[0], what: 'messages' }, p.second), 'not_found');
    assert.equal(await refused('sync_prune', { id: ids[0], expected: 'p1.[]', finished: false }, p.second), 'not_found');
    assert.deepEqual((await ask('ls', { ids }, p.second)).sessions, []);
    for (const op of ['rm', 'restore'] as const) assert.deepEqual(await ask(op, { ids }, p.second), { ids: [] });
    assert.deepEqual((await ask('sessions_save', { sessions: [{ id: ids[0], state: 'idle' }] }, p.second)).failed.map((f) => f.code), ['not_found']);
    const theirs = session('one', { messages: [said(2, 'overwritten')], replace: { messages: { from: 0 } } }, { machine_id: there });
    assert.deepEqual((await ask('store_write', { sessions: [theirs] }, p.second)).failed.map((f) => [f.id, f.code]), [[ids[0], 'not_found']]);
    await ask('beat', { machine: there, progress: [{ id: ids[0], progress: 'p1.{"by":"another"}' }] }, p.second);
    assert.equal((await record('one')).progress, 'p1.{}');
    assert.deepEqual(await seqs('one'), [2, 3, 4]);
  });

  it('says what a sign-in reaches', async () => {
    const mine = await ask('access', { sessions: [id('one'), id('none')] });
    assert.equal(mine.user.id, p.first.person.id);
    assert.deepEqual(mine.sessions, [id('one')]);
    assert.deepEqual((await ask('access', { sessions: [id('one')], write: true })).sessions, [id('one')]);
    for (const write of [false, true]) assert.deepEqual((await ask('access', { sessions: [id('one')], write }, p.second)).sessions, []);
    assert.equal('sessions' in (await ask('access', {})), false);
  });

  it('passes commands on: once, in order, and only between a person\'s own machines', async () => {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    const send = (cid: string) => ask('commands_send', { id: cid, target_machine: here, sender_machine: here, body: `e1.${cid}`, sig: 'sig' });
    assert.equal((await ask('beat', { machine: here })).waiting, false);
    for (const cid of [a, b, a, c]) await send(cid);
    assert.equal((await ask('beat', { machine: here })).waiting, true);
    const took = (await ask('commands_take', { machine: here })).commands;
    assert.deepEqual(took.map((x) => [x.id, x.body, x.sender_machine]), [a, b, c].map((x) => [x, `e1.${x}`, here]));
    assert.deepEqual((await ask('commands_take', { machine: here, ids: [b] })).commands.map((x) => x.id), [b]);
    assert.equal(await refused('commands_take', { machine: here }, p.second), 'not_found');
    assert.deepEqual(await ask('commands_done', { id: a, status: 'done' }, p.second), { changed: false });
    assert.equal(await refused('commands_send', { id: randomUUID(), target_machine: here, sender_machine: there, body: 'x', sig: 'x' }, p.second), 'denied');

    assert.deepEqual(await ask('commands_done', { id: a, status: 'done', result: 'e1.ok', result_sig: 's' }), { changed: true });
    assert.deepEqual(await ask('commands_done', { id: a, status: 'failed' }), { changed: false }, 'the first answer stands');
    await send(a);
    assert.deepEqual((await ask('commands_take', { machine: here })).commands.map((x) => x.id), [b, c], 'sent again after it was answered, it does not run twice');
    assert.deepEqual(await ask('commands_done', { id: a, status: 'withdrawn' }), { changed: false }, 'too late to take back');
    assert.deepEqual(await ask('commands_done', { id: b, status: 'withdrawn' }), { changed: true });
    assert.deepEqual((await ask('commands_take', { machine: here })).commands.map((x) => x.id), [c]);
    const { commands } = await ask('replies', { commands: [a, b] });
    assert.deepEqual(commands.map((x) => [x.id, x.status, x.result, x.result_sig]), [[a, 'done', 'e1.ok', 's']]);
    assert.deepEqual((await ask('replies', { commands: [a] }, p.second)).commands, []);
    await ask('commands_done', { id: c, status: 'expired' });
    assert.equal((await ask('beat', { machine: here })).waiting, false);
  });

  it('keeps what happens in sessions, in order', async () => {
    const [one, two] = [id('one'), id('two')];
    const made = Array.from({ length: 6 }, (_, i) => ({ id: randomUUID(), session_id: i % 2 ? two : one, machine_id: here, body: `e1.${i}`, sig: 's' }));
    await ask('live_send', { events: made });
    await ask('live_send', { events: made });
    const { events } = await ask('replies', { sessions: [one, two] });
    assert.deepEqual(events.map((e) => e.body), made.map((e) => e.body));
    const ofOne = events.filter((e) => e.session_id === one);
    const bodies = async (q: Operations['replies'][0]) => (await ask('replies', q)).events.map((e) => e.body);
    assert.deepEqual(await bodies({ sessions: [one], after: ofOne[0].seq }), ['e1.2', 'e1.4']);
    assert.deepEqual(await bodies({ sessions: [one], before: ofOne[2].seq, last: 1 }), ['e1.2']);
    assert.deepEqual(await bodies({ sessions: [one, two], last: 1 }), ['e1.4', 'e1.5'], 'so many of each session');
    const { seq, events: none } = await ask('replies', { sessions: [one], last: 0 });
    assert.deepEqual([seq, none], [ofOne[2].seq, []], 'where they are, without them');
    assert.equal((await ask('replies', { sessions: [id('nowhere')], last: 0 })).seq, 0);
    assert.deepEqual(await bodies({ sessions: [one], reader_machine: here }), [], 'a sealed copy is asked for by its reader');
    assert.deepEqual((await ask('replies', { sessions: [one] }, p.second)).events, []);
    assert.equal(await refused('live_send', { events: [{ ...made[0], id: randomUUID() }] }, p.second), 'not_found');
  });

  it('keeps one key, which only someone who read it can replace', async () => {
    const had = (await ask('keyring_show', {})).keyring;
    const first = await ask('keyring_save', { by_recovery: { wrapped: run }, ...(had && { revision: had.revision }) });
    assert.equal(await refused('keyring_save', { by_recovery: { wrapped: 'second' } }), 'conflict');
    assert.equal(await refused('keyring_save', { by_recovery: { wrapped: 'stale' }, revision: 'made-up' }), 'conflict');
    const { keyring } = await ask('keyring_show', {});
    assert.deepEqual([keyring?.by_recovery, keyring?.revision], [{ wrapped: run }, first.revision]);
    assert.notDeepEqual((await ask('keyring_show', {}, p.second)).keyring?.by_recovery, { wrapped: run });
  });

  it('refuses a sign-in from the moment it is ended', async () => {
    const next = await ask('login_renew', { renew_token: p.ending.renew_token });
    assert.equal(next.person.id, p.first.person.id);
    await ask('ls', { ids: [id('one')] }, next);
    await ask('logout', {}, next);
    const calls: { [K in Operation]?: Operations[K][0] } = {
      ls: {}, machines: {}, access: {}, keyring_show: {}, beat: { machine: here }, store_read: { id: id('one'), what: 'messages' }, store_write: { sessions: [session('late')] },
      store_search: { text: 'teapot' }, commands_take: { machine: here }, replies: { sessions: [id('one')] }, login_renew: { renew_token: next.renew_token },
    };
    for (const [op, body] of Object.entries(calls)) assert.equal(await refused(op as Operation, body as any, next), 'signed_out', op);
    assert.equal(await record('late'), undefined);
    await ask('ls', { ids: [id('one')] });
  });

  it('keeps files behind links that work by themselves, if it has files', async () => {
    if (!found.operations.includes('files')) return;
    const session_id = id('one');
    const url = (l: { url: string }) => {
      assert.ok(l.url.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(l.url), 'a link is https, or on this computer');
      return l.url;
    };
    const put = async (what: 'transcript' | 'documents', names: string[]) => {
      const { links } = await ask('files_put', { session_id, what, names });
      for (const l of links) assert.ok((await fetch(url(l), { method: 'PUT', headers: { 'content-type': 'application/octet-stream', ...l.headers }, body: `of ${l.name}` })).ok);
      return links.map((l) => l.name);
    };
    const get = async (what: 'transcript' | 'documents', names?: string[]) =>
      Promise.all((await ask('files_get', { session_id, what, ...(names && { names }) })).links.map(async (l) => (await fetch(url(l), { headers: l.headers })).text()));
    assert.deepEqual(await put('transcript', ['000000-a', '000001-b', '000002-c']), ['000000-a', '000001-b', '000002-c']);
    assert.deepEqual(await put('transcript', ['000001-b']), [], 'the same name is the same file');
    assert.deepEqual(await get('transcript'), [], 'a file is the session\'s once its record says so');
    await ask('sessions_save', { sessions: [{ id: session_id, chunks: p1(['000000-a', '000001-b']) }] });
    assert.deepEqual(await get('transcript'), ['of 000000-a', 'of 000001-b']);
    assert.deepEqual(await get('transcript', ['000001-b', '000002-c']), ['of 000001-b']);
    assert.deepEqual(await ask('files_rm', { session_id, what: 'transcript', names: ['000001-b', '000002-c'] }), { kept: ['000001-b'] });
    assert.deepEqual(await put('transcript', ['000001-b', '000002-c']), ['000002-c'], 'the one that nothing had is gone');
    await put('documents', ['d1', 'd2']);
    const doc = (n: string, updated_at: string) => ({ id: `${run}-${n}`, session_id, machine_id: here, path: `docs/${n}.md`, name: n, size_bytes: 5, updated_at });
    await ask('files_put', { session_id, what: 'documents', documents: [doc('d1', MADE), doc('d2', '2026-01-03T03:04:05.000Z')] });
    const { files, next } = await ask('files', { session_id, limit: 1 });
    assert.deepEqual([files.map((f) => f.path), next], [['docs/d2.md'], undefined], 'newest first');
    assert.equal((await ask('files', { session_id })).files.length, 2);
    assert.deepEqual(await get('documents', ['d1']), ['of d1']);
    assert.deepEqual(await ask('files_rm', { session_id, what: 'documents', names: ['d1'] }), { kept: ['d1'] });
    // Nobody else's, and no name that could lead out of the session's own folder.
    assert.deepEqual((await ask('files', { session_id }, p.second)).files, []);
    for (const op of ['files_put', 'files_get', 'files_rm'] as const) {
      assert.equal(await refused(op, { session_id, what: 'transcript', names: ['000000-a'] }, p.second), 'not_found', op);
      assert.equal(await refused(op, { session_id, what: 'transcript', names: ['../x'] }), 'invalid', op);
    }
    const [link] = (await ask('files_get', { session_id, what: 'documents', names: ['d1'] })).links;
    // Not its last character: part of that one may be left over from the encoding, and then any will do.
    const changed = link.url.replace(/.(?=.{11}$)/, (c) => (c === 'A' ? 'B' : 'A'));
    assert.ok((await fetch(changed)).status >= 400, 'a link is good for what it was made for');
  });

  /** A code as sf makes one: what is sent of it is the name of its row, and what proves the rest. */
  const newCode = () => {
    const proof = randomBytes(32).toString('hex');
    return { proof, row: { id: randomBytes(16).toString('hex'), auth_hash: createHash('sha256').update(proof).digest('hex') } };
  };
  const open_ = async (op: Operation, body: object) => {
    const res = await raw(op, JSON.stringify(body));
    return res.status === 200 ? ((await res.json()) as any) : (await refusal(res)).code;
  };

  it('signs a machine in once with a one-time code, if it has them', async () => {
    if (!found.operations.includes('pair_create')) return;
    const { proof, row } = newCode();
    const { expires } = await ask('pair_create', { ...row, wrapped_key: 'locked', machine: here });
    assert.ok(Date.parse(expires) > Date.now());
    assert.equal(await open_('pair_claim', { id: row.id, auth: randomBytes(32).toString('hex') }), 'denied', 'a wrong code uses nothing up');
    const got = await open_('pair_claim', { id: row.id, auth: proof });
    assert.deepEqual(misfits(got, shapes('pair_claim').out), []);
    assert.deepEqual([got.wrapped_key, got.machine_id], ['locked', here]);
    assert.equal(await open_('pair_claim', { id: row.id, auth: proof }), 'denied', 'it works once');
    const made: SignIn = await open_('login_finish', { ticket: got.ticket });
    assert.equal(made.person.id, p.first.person.id);
    assert.equal((await ask('machines', { ids: [here] }, made)).machines.length, 1);
    await ask('logout', {}, made);
    assert.equal(await open_('login_finish', { ticket: got.ticket }), 'denied');
    assert.equal(await refused('pair_create', { ...newCode().row, wrapped_key: 'x', machine: here }, p.second), 'denied', 'with a machine of one\'s own');
    const bare = newCode();
    await ask('pair_create', bare.row);
    assert.equal((await open_('pair_claim', { id: bare.row.id, auth: bare.proof })).wrapped_key ?? null, null, 'from the web app it brings no key');
  });

  it('lets browsers and apps in with a machine\'s word, and removes them, if it can', async () => {
    if (!found.operations.includes('trust')) return;
    const sig = 'A'.repeat(86) + '==';
    const letIn = async (op: 'trust_browser' | 'trust_app') => {
      const [{ proof, row }, browser] = [newCode(), randomUUID()];
      await ask(op, { ...row, wrapped_key: 'locked', machine: here, browser, browser_sig: sig });
      assert.equal(await refused('pair_claim', { id: row.id, auth: proof, name: 'Safari on Mac' }, p.second), 'denied', 'for the one whose machine made it');
      assert.deepEqual(await ask('pair_claim', { id: row.id, auth: proof, name: 'Safari on Mac' }), { browser, wrapped_key: 'locked' });
      return browser;
    };
    const [one, two] = [await letIn('trust_browser'), await letIn('trust_browser')];
    const { browsers } = await ask('trust', { browser: one });
    assert.deepEqual(browsers.map((b) => [b.id, b.name, b.machine_id, b.sig]), [[one, 'Safari on Mac', here, sig]]);
    assert.deepEqual((await ask('trust', {}, p.second)).browsers, []);
    const sent = [randomUUID(), randomUUID()];
    for (const c of sent) await ask('commands_send', { id: c, target_machine: here, sender_browser: one, body: 'sealed', sig: '' });
    await ask('commands_send', { id: randomUUID(), target_machine: here, sender_browser: two, body: 'sealed', sig: '' });
    const mine = await ask('replies', { browser: one, since: MADE });
    assert.deepEqual([mine.commands.map((c) => [c.id, c.status]), mine.events], [sent.map((c) => [c, 'queued']), []]);
    assert.deepEqual((await ask('replies', { browser: one, since: new Date(Date.now() + 3600_000).toISOString() })).commands, []);
    assert.deepEqual((await ask('replies', { browser: one }, p.second)).commands, []);
    await ask('trust_rm', { kind: 'browser', id: one }, p.second);
    assert.equal((await ask('trust', {})).browsers.length, 2, 'nobody removes another\'s');
    await ask('trust_rm', { kind: 'browser', id: one });
    await ask('trust_rm', { kind: 'browser', id: one });
    assert.deepEqual((await ask('trust', {})).browsers.map((b) => b.id), [two]);

    const app = await letIn('trust_app');
    const made = await ask('trust_token', { name: `app ${run}`, app: { id: app, key: Buffer.alloc(32, 1).toString('base64') } });
    assert.deepEqual((await ask('trust', {})).tokens.map((t) => [t.id, t.name, t.app]), [[made.id, `app ${run}`, app]]);
    const token = await ask('trust_token', { name: `reads ${run}`, scope: { projects: ['none'] } });
    // At the base: a shorter way (routes) is for sign-ins.
    const withToken = async (op: Operation, body: object) => {
      const res = await fetch(found.base + op, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token.token}` }, body: JSON.stringify(body) });
      return res.status === 200 ? 'yes' : (await refusal(res)).code;
    };
    assert.equal(await withToken('machines', {}), 'yes');
    assert.equal(await withToken('trust_token', { name: 'more' }), 'denied', 'a token makes no tokens');
    assert.equal(await withToken('rm', { ids: [id('one')] }), 'denied');
    await ask('trust_rm', { kind: 'token', id: token.id });
    assert.equal(await withToken('machines', {}), 'signed_out');
    await ask('trust_rm', { kind: 'app', id: app });
    assert.deepEqual((await ask('trust', {})), { browsers: (await ask('trust', { browser: two })).browsers, tokens: [] }, 'an app\'s token goes with it');
  });

  it('keeps teams, and says no in words, if it has them', async () => {
    if (!found.operations.includes('team')) return;
    const team = `made-up-${run}`;
    const [a, b] = [{ team, machine: here }, { team, machine: there }];
    await ask('team_put_team', a);
    assert.equal(await refused('team', { team }, p.second), 'not_found', 'an outsider isn\'t told that it is there');
    await ask('team_invite', { ...a, email: p.second.person.email! });
    await ask('team_join', b, p.second);
    assert.equal(await refused('team_put_project', { ...b, project: 'pay', repos: ['pay*'], machines: [] }, p.second), 'denied');
    await ask('team_put_project', { ...a, project: 'pay', repos: ['pay*'], machines: [] });
    await ask('team_put_role', { ...a, role: { Role: 'reader', Actions: ['sf:ListSessions'] } });
    await ask('team_put_policy', { ...a, policy: { Policy: 'none', Statement: [{ Effect: 'Deny', Action: 'sf:ReadTranscript' }] } });
    await ask('team_put_group', { ...a, group: 'devs', add: [p.second.person.email!] });
    await ask('team_grant', { ...a, who: 'group:devs', role: 'reader', on: 'project:pay' });
    await ask('team_put_session', { ...a, session: id('one'), share: true });
    assert.equal((await record('one', p.second))?.id, id('one'));
    const put = await ask('team_put_machine', { ...a, name: `here-${run}`, join: true, commands: true });
    assert.equal(put.machine_id, here);
    assert.equal((await ask('team_check', { action: 'sf:ListSessions', resource: `sfn:${team}:session/${id('one')}` }, p.second)).decision, 'ALLOW');
    const { entries } = await ask('team_log', { team, limit: 100 });
    assert.ok(entries.some((e) => e.decision !== 'ALLOW'), 'the refusal is in the log');
    assert.equal(await refused('team_log', { team }, p.second), 'denied');
    assert.ok(Array.isArray((await ask('team', { team, unused_days: 1 })).unused));
    await ask('team_put_session', { ...a, session: id('one'), share: false });
    await ask('team_put_machine', { ...a, name: `here-${run}`, join: false });
    await ask('team_grant', { ...a, who: 'group:devs', role: 'reader', on: 'project:pay', undo: true });
    for (const [op, name] of [['team_rm_group', 'devs'], ['team_rm_role', 'reader'], ['team_rm_policy', 'none'], ['team_rm_project', 'pay'], ['team_rm_member', p.second.person.email!]] as const) await ask(op, { ...a, name });
    await ask('team_rm_team', a);
    assert.deepEqual((await ask('team', {})).teams, []);
  });

  it('says where to listen for updates, if it has them', async () => {
    if (!found.operations.includes('live')) return;
    const all = await ask('live', { machine: here, replies: true, screen: 'one', moved: true });
    for (const t of ['machine', 'replies', 'screen', 'moved']) assert.ok(all.topics[t], t);
    assert.match(all.url, /^wss?:\/\//);
    assert.ok(Date.parse(all.expires) > Date.now());
    assert.equal(new Set(Object.values(all.topics)).size, Object.keys(all.topics).length, 'each is one of its own');
    assert.deepEqual(Object.keys((await ask('live', { replies: true })).topics), ['replies'], 'only what was asked for');
    assert.notEqual((await ask('live', { moved: true }, p.second)).topics.moved, all.topics.moved);
  });

  it('answers the web app\'s pages, if it does', async () => {
    if (!found.operations.includes('app_now')) return;
    await ask('store_write', { sessions: [session('page', { messages: [said(0, 'hi'), said(1, 'hello')] })] });
    assert.ok((await ask('app_now', {})).sessions.some((s) => s.id === id('page')));
    const page: any = await ask('app_session', { id: id('page'), limit: 1 });
    assert.deepEqual([page.session.id, page.messages.length], [id('page'), 1]);
    assert.ok((await ask('app_activity', {}))[here]);
    if (!found.operations.includes('app_projects')) return;
    const [project] = (await ask('app_projects', {})).projects;
    assert.ok((await ask('app_projects', { key: project.key })).sessions!.length);
    assert.deepEqual(await ask('app_projects', { key: project.key }, p.second), { projects: [], sessions: [] });
    assert.equal(await refused('app_session', { id: id('page') }, p.second), 'not_found');
    assert.ok(!(await ask('app_now', {}, p.second)).sessions.some((s) => s.id === id('page')));
  });

  it('keeps skills with the versions before, if it has them', async () => {
    if (!found.operations.includes('skills')) return;
    const name = `made-up-${run}`;
    const save = (body: string, o: Partial<Operations['skills_save'][0]> = {}) => ({ name, description: 'Made up.', body, machine: here, ...o });
    const one = await ask('skills_save', save('one'));
    assert.deepEqual(await ask('skills_save', save('one')), one, 'the same again');
    assert.equal(await refused('skills_save', save('other')), 'conflict');
    const two = await ask('skills_save', save('two', { revision: one.revision }));
    assert.equal(await refused('skills_save', save('stale', { revision: one.revision })), 'conflict');
    await ask('skills_save', save('three', { replace: true }));
    const now = await ask('skills_show', { name });
    assert.deepEqual([now.skill.body, now.skill.version, now.versions.map((v) => v.version)], ['three', two.version + 1, [two.version, one.version]]);
    assert.equal((await ask('skills_show', { name, version: one.version })).skill.body, 'one');
    assert.equal(await refused('skills_show', { name }, p.second), 'not_found');
    const names = async (deleted?: boolean) => (await ask('skills', { ...(deleted && { deleted }) })).skills.map((s) => s.name).filter((n) => n === name);
    await ask('skills_rm', { name, machine: here });
    await ask('skills_rm', { name, machine: here });
    assert.deepEqual([await names(), await names(true)], [[], [name]]);
    assert.equal(await refused('skills_show', { name }), 'not_found');
    await ask('skills_restore', { name, machine: here });
    assert.deepEqual([await names(), await names(true)], [[name], []]);
    assert.equal(await refused('skills_rm', { name: 'no-such-skill' }), 'not_found');
    await ask('skills_rm', { name, machine: here });
  });

  it('answers agents by their own protocol, if it does', async () => {
    if (!found.operations.includes('mcp')) return;
    const tools = async (more = {}) => {
      const out: any = await ask('mcp', { jsonrpc: '2.0', id: 7, method: 'tools/list', ...more });
      assert.equal(out.id, 7);
      return out.result.tools.map((t: { name: string }) => t.name);
    };
    assert.ok((await tools()).includes('ls'));
    assert.ok((await tools({ manager: true })).length > (await tools()).length);
    assert.deepEqual(await ask('mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }), {});
    assert.deepEqual(await ask('telemetry', {}), {});
    assert.equal(await refused('telemetry', { resourceLogs: 'none' }), 'invalid');
    assert.equal(await refused('save', { messages: [] }), 'invalid');
  });

  // Last: it ends the first person's other sign-ins.
  it('removes a machine for good, and every other sign-in with it', async () => {
    assert.equal(await refused('machines_rm', { id: here }, p.second), 'not_found');
    await ask('ls', { ids: [] }, p.other);
    await ask('machines_rm', { id: here });
    assert.equal(await refused('ls', {}, p.other), 'signed_out');
    assert.ok((await ask('machines', { ids: [here] })).machines[0].revoked_at);
    assert.equal(await refused('machines_save', { id: here, name: 'back' }), 'denied');
    assert.equal((await ask('store_write', { sessions: [session('after')] })).failed.length, 1);
    assert.deepEqual(await ask('rm', { ids: [id('one')] }), { ids: [id('one')] }, 'its sessions are still the person\'s to remove');
    await ask('machines_rm', { id: there }, p.second);
  });
}
