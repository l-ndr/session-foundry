import { API, MAX_REQUEST, REQUIRED, STATUS } from '../../api/groups.js';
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

/** What a test sets beside the rows: whom the person's teams show them, and whether the files are open to anyone. */
interface Around { team: { directory: { people: Record<string, string>; teams: Record<string, string> }; reads: Map<string, string | null> }; storage: { public: boolean } }

export function fakeApi(tables: Tables, files: Map<string, Buffer>, around: Around, maxRows = 1000) {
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
      const out: Operations['store_write'][1] = { saved: 0, failed: [] };
      for (const x of list) {
        try {
          save(x);
          out.saved++;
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
    const whose = (r: any, w: string) => w === 'all' || mine(r) === (w === 'mine');
    const page = (rows: any[], q: { limit?: number; next?: string }) => {
      const from = Number(q.next ?? 0);
      const end = Math.min(rows.length, q.limit ?? Infinity);
      const to = Math.min(from + maxRows, end);
      return { rows: rows.slice(from, to), more: to < end ? { next: String(to) } : {} };
    };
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
      ls(q) {
        const by = { id: undefined, updated: 'updated_at', state: 'state_at' }[q.order ?? 'id'];
        const p = page(tables.sf_sessions.filter((s) => Boolean(s.deleted_at) === Boolean(q.deleted) && whose(s, q.whose ?? 'all')
          && (!q.ids || q.ids.includes(s.id)) && (!q.machines || q.machines.includes(s.machine_id)) && (!q.not_machine || s.machine_id !== q.not_machine)
          && (!q.agent || s.agent === q.agent) && (!q.account || s.account === q.account) && (!q.native_id || s.native_id === q.native_id)
          && (!q.states || q.states.includes(s.state)) && (!q.updated_since || s.updated_at >= q.updated_since) && (!q.state_since || s.state_at >= q.state_since)
          && (!q.moved_since || s.progress_at > q.moved_since || (s.state === 'running' && s.state_at > q.moved_since))
          && (!q.needs || String(s.progress ?? '').includes('"needs":')) && (!q.stored || s.chunks || s.prune_chunks))
          .sort((a, b) => (by ? String(b[by] ?? '').localeCompare(String(a[by] ?? '')) : 0) || (a.id < b.id ? -1 : 1)), q);
        return { sessions: p.rows.map((s) => pick(s, q.fields)), ...p.more };
      },
      access: (q) => ({
        user: { id: ME, email: 'me@example.test' }, people: around.team.directory.people, teams: around.team.directory.teams,
        ...(q.check && { warnings: around.storage.public ? [{ what: 'Files in the cloud can be downloaded by anyone', fix: 'Close them.' }] : [] }),
      }),
      machines(q) {
        const p = page(tables.sf_machines.filter((m) => whose(m, q.whose ?? 'mine') && (!q.ids || q.ids.includes(m.id))).sort((a, b) => (a.id < b.id ? -1 : 1)), q);
        return { machines: p.rows.map((m) => pick(m, q.fields)), ...p.more };
      },
      machines_save({ id, revision: _, ...given }) {
        const m = machine(id);
        if (!m && (!given.name || !given.platform)) throw new Refused('not_found', 'There is no such machine.');
        const row = m ?? tables.sf_machines[tables.sf_machines.push({ id, revoked_at: null, last_seen: now() }) - 1];
        Object.assign(row, given, given.accounts !== undefined && { accounts_at: now() });
        return { revision: 'r' };
      },
      sync_prune({ id, expected, finished }) {
        const s = session(id);
        if (s[finished ? 'prune_chunks' : 'chunks'] !== expected || (!finished && (s.prune_chunks || !JSON.parse(s.meta.slice(3)).local))) return { changed: false };
        Object.assign(s, finished ? { prune_chunks: null } : { prune_chunks: s.chunks, chunks: null });
        return { changed: true };
      },
      store_read(q) {
        const s = tables.sf_sessions.find((r) => r.id === q.id);
        if (q.what === 'steps' && s && !mine(s)) throw new Refused('denied', 'You may not read what this session did, only what was said.');
        const all = tables[q.what === 'steps' ? 'sf_steps' : 'sf_messages'].filter((r) => r.session_id === q.id).sort((a, b) => (q.order === 'newest' ? b.seq - a.seq : a.seq - b.seq));
        const p = page(all, q);
        return { rows: p.rows.map(({ seq, turn, body }) => ({ seq, ...(turn !== undefined && { turn }), body })), ...p.more };
      },
      store_search(q) {
        // By words only, roughly: a message (or the session's title, folder and branch) holding every word of the query.
        const terms: string[] = q.text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
        const hit = (stored: string, ...keys: string[]) => {
          const text = stored?.startsWith('p1.') ? keys.map((k) => JSON.parse(stored.slice(3))[k] ?? '').join(' ').toLowerCase() : '';
          return terms.length > 0 && terms.every((t) => text.includes(t));
        };
        const hits = tables.sf_sessions.filter((s) => !s.deleted_at && (!q.agent || q.agent === s.agent) && (!q.account || q.account === s.account) && (!q.machines || q.machines.includes(s.machine_id)))
          .flatMap((s) => {
            if (hit(s.meta, 'title', 'cwd', 'gitBranch')) return [{ session_id: s.id, seq: -1, role: 'title' }];
            const m = tables.sf_messages.find((x) => x.session_id === s.id && hit(x.body, 'text'));
            return m ? [{ session_id: s.id, seq: m.seq, role: JSON.parse(m.body.slice(3)).role }] : [];
          });
        return { mode: 'keyword', hits: hits.slice(0, q.limit ?? 20).map((h, i) => ({ ...h, score: 1 / (61 + i), keyword_rank: i + 1, semantic_rank: null, snippet: '' })) };
      },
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
      files(q) {
        const p = page(tables.sf_files.filter((f) => !q.session_id || f.session_id === q.session_id)
          .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) || (a.id < b.id ? -1 : 1)), q);
        return { files: p.rows, ...p.more };
      },
      files_get(q) {
        const s = tables.sf_sessions.find((r) => r.id === q.session_id);
        const act = `${q.session_id} ${q.what === 'documents' ? 'sf:ReadFiles' : 'sf:ReadTranscript'}`;
        const owner = around.team.reads.has(act) ? around.team.reads.get(act) : !s || mine(s) ? ME : null;
        if (!owner) throw new Refused('denied', 'Your team does not let you read this.');
        const at = (n: string) => `${owner}/${q.session_id}/${q.what === 'documents' ? 'files/' : ''}${n}`;
        const names = q.names ?? has(q);
        if (names.some((n) => !files.has(at(n)))) throw new Refused('not_found', 'That file is not in the cloud.');
        return { links: names.map((name) => ({ name, url: `${origin}/get/${at(name)}` })), expires: new Date(Date.now() + 60_000).toISOString() };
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
    if (url.pathname.startsWith('/get/') && method === 'GET') {
      const data = files.get(url.pathname.slice('/get/'.length));
      return data ? new Response(new Uint8Array(data)) : say(404, { message: 'no such file' });
    }
    const known = answers(url.origin);
    if (url.pathname === `${at}/.well-known/session-foundry.json`) {
      return say(200, { api: API, provider: 'fake', package: 'session-foundry-fake', version: '0.0.0', base: `${url.origin}${at}/v1/`, operations: [...new Set([...REQUIRED, ...Object.keys(known)])] });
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
