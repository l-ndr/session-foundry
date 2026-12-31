import { API, MAX_REQUEST, STATUS } from '../../api/groups.js';
import type { ApiError, Operation, Operations } from '../../api/types.js';
import { misfits, shapes } from '../../api/test/schema.js';

/**
 * The sf API on the rows of fake-supabase.ts, for one person, so that a test can look at those rows whichever
 * way they were written. Every request is held to the contract (api/openapi.json). Who may do what is not
 * tested here: api/test/contract.ts does that against the real database.
 */

type Tables = Record<string, any[]>;
type Answers = { [K in Operation]?: (body: Operations[K][0]) => Operations[K][1] };

/** The operations among these requests, in order. */
export const asked = (requests: { url: string }[]) => requests.map((r) => /\/sf-api\/v1\/(\w+)$/.exec(r.url)?.[1]).filter((op) => op !== undefined);

export class Refused extends Error {
  constructor(public code: ApiError['code'], message: string) {
    super(message);
  }
}

const ME = 'user-1';
const mine = (r: any) => (r.owner_id ?? ME) === ME;
const now = () => new Date().toISOString();

export function fakeApi(tables: Tables, files: Map<string, Buffer>) {
  const answers = (origin: string): Answers => {
    const session = (id: string) => {
      const s = tables.sf_sessions.find((r) => r.id === id && mine(r));
      if (!s) throw new Refused('not_found', 'There is no such session.');
      return s;
    };
    const machine = (id?: string | null) => {
      const m = tables.sf_machines.find((r) => r.id === id);
      if (m?.revoked_at) throw new Refused('denied', 'This machine was removed. Run sf login.');
      return m;
    };
    const each = (list: any[], save: (x: any) => void, id: (x: any) => string) => {
      const out: Operations['store_write'][1] = { saved: [], failed: [] };
      for (const x of list) {
        try {
          save(x);
          out.saved.push(id(x));
        } catch (err) {
          if (!(err instanceof Refused)) throw err;
          out.failed.push({ id: id(x), code: err.code, message: err.message });
        }
      }
      return out;
    };
    const rows = (table: string, id: string, given: any[] = [], range?: { from: number; to?: number }) => {
      tables[table] = tables[table].filter((r) => r.session_id !== id
        || !((range && r.seq >= range.from && r.seq < (range.to ?? Infinity)) || given.some((g) => g.seq === r.seq)))
        .concat(given.map((g) => ({ session_id: id, ...g })));
    };
    const folder = (q: { session_id: string; what: string }) => `${ME}/${q.session_id}/${q.what === 'documents' ? 'files/' : ''}`;
    const has = (q: { session_id: string; what: string }): string[] => (q.what === 'documents'
      ? tables.sf_files.filter((f) => f.session_id === q.session_id).map((f) => f.name)
      : JSON.parse(session(q.session_id).chunks?.slice(3) ?? '[]'));
    const pick = (r: any, fields?: string[]) => (fields ? Object.fromEntries(Object.entries(r).filter(([k]) => k === 'id' || fields.includes(k))) : r);
    return {
      login_renew: () => ({ access_token: 'at', renew_token: 'rt2', expires: new Date(Date.now() + 3600_000).toISOString(), person: { id: ME, email: 'me@example.test' } }),
      beat({ machine: id, load, progress }) {
        const m = machine(id);
        const at = now();
        if (load && m) Object.assign(m, load, { last_seen: at, load_at: at });
        for (const { id: s, ...p } of progress ?? []) Object.assign(tables.sf_sessions.find((r) => r.id === s && mine(r)) ?? {}, p);
        return { now: at, waiting: tables.sf_commands.some((c) => c.target_machine === id && c.status === 'queued') };
      },
      ls: (q) => ({
        sessions: tables.sf_sessions.filter((s) => (!q.ids || q.ids.includes(s.id)) && Boolean(s.deleted_at) === Boolean(q.deleted)
          && (!q.machines || q.machines.includes(s.machine_id))).slice(0, q.limit ?? 1000).map((s) => pick(s, q.fields)),
      }),
      rm: ({ ids }) => ({ ids: ids.filter((id) => tables.sf_sessions.some((s) => s.id === id && mine(s) && ((s.deleted_at ??= now()), true))) }),
      restore: ({ ids }) => ({ ids: ids.filter((id) => tables.sf_sessions.some((s) => s.id === id && mine(s) && ((s.deleted_at = null), true))) }),
      store_write: ({ sessions }) => each(sessions, (x: Operations['store_write'][0]['sessions'][number]) => {
        const { line_count, chunks, synced_at: _, ...first } = x.record;
        let s = tables.sf_sessions.find((r) => r.id === first.id);
        if (s && !mine(s)) throw new Refused('not_found', 'There is no such session.');
        if (!s) {
          machine(first.machine_id);
          tables.sf_sessions.push((s = { ...first }));
        }
        rows('sf_messages', first.id, x.messages, x.replace?.messages);
        rows('sf_steps', first.id, x.steps, x.replace?.steps);
        if (!x.partial) Object.assign(s, first, line_count !== undefined && { line_count }, chunks !== undefined && { chunks }, { synced_at: now() });
      }, (x) => x.record.id),
      files_put(q) {
        session(q.session_id);
        for (const d of q.documents ?? []) tables.sf_files = tables.sf_files.filter((f) => f.id !== d.id).concat(d);
        return {
          links: (q.names ?? []).filter((n) => !files.has(folder(q) + n)).map((name) => ({ name, url: `${origin}/put/${folder(q)}${name}`, headers: { 'content-type': 'application/octet-stream' } })),
        };
      },
      files_rm(q) {
        session(q.session_id);
        const kept = q.names.filter((n) => has(q).includes(n));
        for (const n of q.names) if (!kept.includes(n)) files.delete(folder(q) + n);
        return { kept };
      },
      live: (q) => ({
        url: `${origin.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=anon&vsn=1.0.0`, ticket: 'at', expires: new Date(Date.now() + 3600_000).toISOString(),
        topics: { ...(q.machine && { machine: `realtime:sf:${q.machine}` }) },
      }),
    };
  };

  /** The answer to a request that is for the API, or undefined. */
  return (method: string, url: URL, raw: unknown): Response | undefined => {
    const say = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const at = '/functions/v1/sf-api';
    if (url.pathname.startsWith('/put/') && method === 'PUT') {
      files.set(url.pathname.slice('/put/'.length), Buffer.from(raw as Uint8Array));
      return say(200, {});
    }
    const known = answers(url.origin);
    if (url.pathname === `${at}/.well-known/session-foundry.json`) {
      return say(200, { api: API, provider: 'fake', package: 'session-foundry-fake', version: '0.0.0', base: `${url.origin}${at}/v1/`, operations: Object.keys(known) });
    }
    const op = url.pathname.startsWith(`${at}/v1/`) ? url.pathname.slice(`${at}/v1/`.length) as Operation : undefined;
    if (!op) return undefined;
    try {
      if (!known[op]) throw new Refused('unsupported', `This fake has no ${op}.`);
      const text = typeof raw === 'string' ? raw : Buffer.from((raw as Uint8Array) ?? []).toString();
      if (Buffer.byteLength(text) > MAX_REQUEST) throw new Refused('too_large', 'The request is over 2 MB.');
      const body = JSON.parse(text);
      const wrong = misfits(body, shapes(op).in);
      if (wrong.length) throw new Refused('invalid', wrong.slice(0, 3).join('; '));
      return say(200, (known[op] as (b: unknown) => unknown)(body));
    } catch (err) {
      if (err instanceof Refused) return say(STATUS[err.code], { code: err.code, message: err.message });
      throw err;
    }
  };
}
