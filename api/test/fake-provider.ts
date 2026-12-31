import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { API, MAX_ANSWER, MAX_REQUEST, MAX_ROWS, OPEN, REQUIRED, STATUS } from '../groups.js';
import type { ApiError, Command, IdsIn, IdsOut, Keyring, LiveEvent, Machine, Message, Operation, Operations, Person, Session, SignIn, Step } from '../types.js';
import { misfits, shapes } from './schema.js';

/**
 * The smallest provider there is: the required operations, in memory, for one test. It answers as the contract
 * says and has no optional group, so it also shows what sf does without them. Emailed codes are always 123456.
 */

type Required = (typeof REQUIRED)[number];
type Answers = { [K in Required]: (body: Operations[K][0], who: Caller) => Operations[K][1] };
type Caller = { person: Person; signIn: string };
type Row<T> = T & { owner: string };

export class Refused extends Error {
  constructor(public code: ApiError['code'], message: string) {
    super(message);
  }
}
const no = (code: ApiError['code'], message: string): never => {
  throw new Refused(code, message);
};
const now = () => new Date().toISOString();
const set = <T extends object>(row: T, patch: object) => Object.assign(row, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));

export interface Fake {
  address: string;
  /** A new sign-in for this email, as if its code had been typed. */
  signIn(email: string): SignIn;
  close(): Promise<void>;
}

export async function fakeProvider(): Promise<Fake> {
  const people = new Map<string, Person>();
  const signIns = new Map<string, { person: Person; access: string; renew: string }>();
  const keyrings = new Map<string, Keyring>();
  const machines = new Map<string, Row<Machine>>();
  const sessions = new Map<string, Row<Session>>();
  const messages = new Map<string, Map<number, Message>>();
  const steps = new Map<string, Map<number, Step>>();
  const commands = new Map<string, Row<Command>>();
  const events = new Map<string, Row<LiveEvent> & { seq: number }>();
  let count = 0;

  const signIn = (email: string): SignIn => {
    const person = people.get(email) ?? { id: randomUUID(), email };
    people.set(email, person);
    return issue(randomUUID(), person);
  };
  const issue = (id: string, person: Person): SignIn => {
    const s = { person, access: randomBytes(24).toString('hex'), renew: randomBytes(24).toString('hex') };
    signIns.set(id, s);
    return { access_token: s.access, renew_token: s.renew, expires: new Date(Date.now() + 3600_000).toISOString(), person };
  };

  const mine = <T extends { owner: string }>(row: T | undefined, who: Caller, what: string): T =>
    row?.owner === who.person.id ? row : no('not_found', `There is no such ${what}.`);
  const live = (id: string | undefined | null, who: Caller) => {
    const m = mine(machines.get(id ?? ''), who, 'machine');
    return m.revoked_at ? no('denied', 'This machine was removed. Run sf login.') : m;
  };
  const stale = (have: string | undefined, sent: string | undefined) => {
    if (sent !== undefined && sent !== have) no('conflict', 'It was changed in the meantime. Read it again.');
  };
  const pick = (row: object, fields?: string[]) =>
    Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'owner' && (!fields || k === 'id' || fields.includes(k))));
  /** One answer's worth of rows, from where `next` says. */
  const page = <T>(rows: T[], next?: string, limit = Infinity, part = MAX_ROWS): { rows: T[]; next?: string } => {
    const from = Number(next ?? 0);
    const out: T[] = [];
    let bytes = 0;
    for (const r of rows.slice(from, Math.min(from + MAX_ROWS, from + part, limit))) {
      bytes += Buffer.byteLength(JSON.stringify(r));
      if (out.length && bytes > MAX_ANSWER * 0.9) break;
      out.push(r);
    }
    const end = from + out.length;
    return { rows: out, ...(end < Math.min(rows.length, limit) && { next: String(end) }) };
  };
  const each = (list: Session[], save: (s: Session) => void) => {
    const out: Operations['sessions_save'][1] = { saved: 0, failed: [] };
    for (const { id } of list.map((s, i) => ({ id: s.id, i }))) {
      try {
        save(list.find((s) => s.id === id)!);
        out.saved++;
      } catch (err) {
        if (!(err instanceof Refused)) throw err;
        out.failed.push({ id, code: err.code, message: err.message });
      }
    }
    return out;
  };
  const trash = ({ ids }: IdsIn, who: Caller, at: string | null): IdsOut => ({
    ids: ids.filter((id) => {
      const s = sessions.get(id);
      if (s?.owner !== who.person.id) return false;
      s.deleted_at = at && (s.deleted_at ?? at);
      return true;
    }),
  });
  const replace = <T extends { seq: number }>(have: Map<number, T>, rows: T[] = [], range?: { from: number; to?: number }) => {
    if (range) for (const seq of have.keys()) if (seq >= range.from && seq < (range.to ?? Infinity)) have.delete(seq);
    for (const r of rows) have.set(r.seq, r);
  };

  const answers: Answers = {
    login_start: () => ({}),
    login_finish: ({ email, code }) => (email && code === '123456' ? signIn(email) : no('denied', 'That code is not right, or was used. Run sf login again.')),
    login_renew({ renew_token }) {
      const at = [...signIns].find(([, s]) => s.renew === renew_token);
      return at ? issue(at[0], at[1].person) : no('signed_out', 'This sign-in has ended. Run sf login.');
    },
    logout({ others }, who) {
      for (const [id, s] of signIns) if (s.person.id === who.person.id && (id === who.signIn) !== Boolean(others)) signIns.delete(id);
      return {};
    },
    keyring_show: (_, who) => ({ keyring: keyrings.get(who.person.id) ?? null }),
    keyring_save({ by_recovery, revision }, who) {
      const have = keyrings.get(who.person.id);
      if (have?.revision !== revision) no('conflict', 'There is a key already, or a newer one. Read it again.');
      const next = String(++count);
      keyrings.set(who.person.id, { by_recovery, created_at: have?.created_at ?? now(), rotated_at: have ? now() : null, revision: next });
      return { revision: next };
    },
    machines({ ids, whose = 'mine', fields, next }, who) {
      const all = whose === 'others' ? [] : [...machines.values()].filter((m) => m.owner === who.person.id && (!ids || ids.includes(m.id)));
      const p = page(all.map((m) => pick(m, fields) as unknown as Machine), next);
      return { machines: p.rows, ...(p.next && { next: p.next }) };
    },
    machines_save({ revision, ...patch }, who) {
      const have = machines.get(patch.id);
      if (have) live(patch.id, who);
      stale(have?.revision, revision);
      const next = String(++count);
      const row = have ?? { id: patch.id, owner: who.person.id, owner_id: who.person.id, revoked_at: null, last_seen: now() };
      machines.set(patch.id, set(row, { ...patch, ...(patch.accounts && { accounts_at: now() }), revision: next }));
      return { revision: next };
    },
    machines_rm({ id }, who) {
      mine(machines.get(id), who, 'machine').revoked_at ??= now();
      return answers.logout({ others: true }, who);
    },
    beat({ machine, load, progress }, who) {
      const m = live(machine, who);
      if (load) set(m, { ...load, last_seen: now(), load_at: now() });
      for (const { id, ...p } of progress ?? []) if (sessions.get(id)?.owner === who.person.id) set(sessions.get(id)!, p);
      return { now: now(), waiting: [...commands.values()].some((c) => c.target_machine === machine && c.status === 'queued') };
    },
    ls(q, who) {
      const rows = [...sessions.values()].filter((s) =>
        s.owner === who.person.id && q.whose !== 'others' && Boolean(s.deleted_at) === Boolean(q.deleted)
        && (!q.ids || q.ids.includes(s.id)) && (!q.machines || q.machines.includes(s.machine_id!)) && s.machine_id !== q.not_machine
        && (!q.agent || s.agent === q.agent) && (!q.account || s.account === q.account) && (!q.states || q.states.includes(s.state!))
        && (!q.updated_since || s.updated_at! >= q.updated_since) && (!q.state_since || (s.state_at ?? '') >= q.state_since)
        && (!q.native_id || s.native_id === q.native_id) && (!q.needs || s.progress?.includes('"needs":'))
        && (!q.moved_since || (s.progress_at ?? '') > q.moved_since || (s.state === 'running' && (s.state_at ?? '') > q.moved_since))
        && (!q.stored || s.chunks || s.prune_chunks));
      const by = { id: undefined, updated: 'updated_at', state: 'state_at' }[q.order ?? 'id'] as 'updated_at' | 'state_at' | undefined;
      rows.sort((a, b) => (by ? (b[by] ?? '').localeCompare(a[by] ?? '') : 0) || (a.id < b.id ? -1 : 1));
      const p = page(rows.map((s) => pick(s, q.fields) as unknown as Session), q.next, q.limit, q.page);
      return { sessions: p.rows, ...(p.next && { next: p.next }) };
    },
    sessions_save: ({ sessions: list }, who) => each(list, (s) => void set(mine(sessions.get(s.id), who, 'session'), s)),
    rm: (q, who) => trash(q, who, now()),
    restore: (q, who) => trash(q, who, null),
    sync_prune({ id, expected, finished }, who) {
      const s = mine(sessions.get(id), who, 'session');
      if ((finished ? s.prune_chunks : s.chunks) !== expected) return { changed: false };
      set(s, finished ? { prune_chunks: null } : { prune_chunks: expected, chunks: null });
      return { changed: true };
    },
    access: ({ sessions: ids }, who) => ({
      user: who.person, people: {}, teams: {}, ...(ids && { sessions: ids.filter((id) => sessions.get(id)?.owner === who.person.id) }),
    }),
    store_write: ({ sessions: list }, who) =>
      each(list.map((s) => s.record), (record) => {
        const part = list.find((s) => s.record === record)!;
        const have = sessions.get(record.id);
        if (have) mine(have, who, 'session');
        else live(record.machine_id, who);
        const { line_count, synced_at: _, ...rest } = record;
        const row = have ?? { ...rest, owner: who.person.id, owner_id: who.person.id };
        sessions.set(record.id, row);
        for (const kind of [messages, steps] as Map<string, Map<number, Message | Step>>[]) if (!kind.has(record.id)) kind.set(record.id, new Map());
        replace(messages.get(record.id)!, part.messages, part.replace?.messages);
        replace(steps.get(record.id)!, part.steps, part.replace?.steps);
        if (!part.partial) set(row, { ...rest, line_count, synced_at: now() });
      }),
    store_read({ id, what, order, limit, next }, who) {
      mine(sessions.get(id), who, 'session');
      const rows = [...((what === 'steps' ? steps : messages).get(id)?.values() ?? [])].sort((a, b) => (order === 'newest' ? b.seq - a.seq : a.seq - b.seq));
      return page(rows, next, limit);
    },
    store_search({ text, limit = 20 }, who) {
      const hits = [...sessions.values()].filter((s) => s.owner === who.person.id && !s.deleted_at).flatMap((s) => {
        const m = [...messages.get(s.id)!.values()].find((x) => x.body.toLowerCase().includes(text.toLowerCase()));
        return m ? [{ session_id: s.id, seq: m.seq, score: 1, keyword_rank: 1, semantic_rank: null, role: 'user', snippet: text }] : [];
      });
      return { mode: 'keyword', hits: hits.slice(0, limit), note: 'this provider searches by words alone' };
    },
    commands_send(c, who) {
      live(c.sender_machine, who);
      if (machines.get(c.target_machine)?.owner !== who.person.id) no('denied', "That is not a machine you may send to.");
      if (!commands.has(c.id)) commands.set(c.id, { ...c, owner: who.person.id, status: 'queued', created_at: now() });
      return {};
    },
    commands_take({ machine, ids, limit = 50 }, who) {
      live(machine, who);
      const all = [...commands.values()].filter((c) => c.target_machine === machine && c.status === 'queued' && (!ids || ids.includes(c.id)));
      return { commands: all.slice(0, limit).map((c) => pick(c) as unknown as Command) };
    },
    commands_done({ id, status, ...result }, who) {
      const c = commands.get(id);
      if (c?.owner !== who.person.id || c.status !== 'queued') return { changed: false };
      if (status === 'withdrawn') commands.delete(id);
      else set(c, { status, ...result });
      return { changed: true };
    },
    live_send({ events: list }, who) {
      for (const e of list) live(e.machine_id, who);
      for (const e of list) if (!events.has(e.id)) events.set(e.id, { ...e, owner: who.person.id, seq: ++count, created_at: now() });
      return {};
    },
    replies(q, who) {
      let found = [...events.values()].filter((e) =>
        e.owner === who.person.id && q.sessions?.includes(e.session_id) && (e.reader_machine ?? undefined) === q.reader_machine
        && (!q.machine || e.machine_id === q.machine) && e.seq > (q.after ?? 0) && e.seq < (q.before ?? Infinity));
      const inThem = found;
      if (q.last !== undefined) found = found.filter((e) => found.filter((x) => x.session_id === e.session_id && x.seq > e.seq).length < q.last!);
      if (q.last === 0) return { commands: [], events: [], seq: Math.max(0, ...inThem.map((e) => e.seq)) };
      const p = page(found.map((e) => pick(e) as unknown as LiveEvent), q.next);
      const asked = q.next ? [] : [...commands.values()].filter((c) => c.owner === who.person.id && q.commands?.includes(c.id));
      return { commands: asked.map((c) => pick(c) as unknown as Command), events: p.rows, ...(p.next && { next: p.next }) };
    },
  };

  const run = (op: string, raw: string, token: string | undefined): unknown => {
    const answer = Object.hasOwn(answers, op) && (answers as Record<string, (b: unknown, who: Caller) => unknown>)[op];
    if (typeof answer !== 'function') return no('unsupported', `This provider has no ${op}.`);
    const [id, s] = [...signIns].find(([, x]) => x.access === token) ?? [];
    if (!s && !OPEN.includes(op as Operation)) no('signed_out', 'This sign-in has ended. Run sf login.');
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      no('invalid', 'The request is not JSON.');
    }
    const wrong = misfits(body, shapes(op).in);
    if (wrong.length) no('invalid', `${wrong.slice(0, 3).join('; ')}.`);
    return answer(body, { person: s?.person ?? { id: '' }, signIn: id ?? '' });
  };

  const server = createServer(async (req, res) => {
    const say = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const data = Buffer.from(JSON.stringify(body));
      const zip = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
      const trace = req.headers.traceparent;
      res.writeHead(status, { 'content-type': 'application/json', ...(zip && { 'content-encoding': 'gzip' }), ...(trace && { traceparent: String(trace) }), ...headers });
      res.end(zip ? gzipSync(data) : data);
    };
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of req) if ((size += part.length) <= MAX_REQUEST) parts.push(part);
    const [, op] = /^\/api\/(\w+)$/.exec(req.url ?? '') ?? [];
    if (req.method === 'GET' && req.url === '/.well-known/session-foundry.json') {
      return say(200, { api: API, provider: 'fake', package: 'session-foundry-provider-fake', version: '0.0.0', base: `${address}/api/`, operations: REQUIRED });
    }
    try {
      if (size > MAX_REQUEST) no('too_large', 'The request is over 2 MB. Send it in parts.');
      say(200, run(op ?? '', Buffer.concat(parts).toString(), /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]));
    } catch (err) {
      if (err instanceof Refused) return say(STATUS[err.code], { code: err.code, message: err.message });
      console.error(err);
      say(500, { message: 'The fake provider failed: see what it printed.' });
    }
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { address, signIn, close: () => new Promise((ok) => (server.close(() => ok()), server.closeAllConnections())) };
}
