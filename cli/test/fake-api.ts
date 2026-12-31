import { createHash, randomUUID } from 'node:crypto';
import { API, MAX_REQUEST, OPTIONAL, REQUIRED, STATUS } from '../../api/groups.js';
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
export const asked = (requests: { url: string }[]) => requests.map((r) => /^(?:\/functions\/v1\/sf-api)?\/v1\/(\w+)$/.exec(r.url)?.[1]).filter((op) => op !== undefined);

export class Refused extends Error {
  constructor(public code: ApiError['code'], message: string) {
    super(message);
  }
}

const ME = 'user-1';
const mine = (r: any) => (r.owner_id ?? ME) === ME;
const now = () => new Date().toISOString();

/** What a test sets beside the rows: whom the person's teams show them, and whether the files are open to anyone. */
interface Around { team: { directory: { people: Record<string, string>; teams: Record<string, string> }; reads: Map<string, string | null>; sender: string; refuse: Map<string, string>; gone: Set<string>; allowed: boolean; through: string | null; answers: boolean; says: (op: string, body: any) => any }; storage: { public: boolean } }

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
    const page = (rows: any[], q: { limit?: number; page?: number; next?: string }) => {
      const from = Number(q.next ?? 0);
      const end = Math.min(rows.length, q.limit ?? Infinity);
      const to = Math.min(from + maxRows, from + (q.page ?? Infinity), end);
      return { rows: rows.slice(from, to), more: to < end ? { next: String(to) } : {} };
    };
    const pick = (r: any, fields?: string[]) => (fields ? Object.fromEntries(Object.entries(r).filter(([k]) => k === 'id' || fields.includes(k))) : r);
    const signIn = (access_token = 'at', renew_token = 'rt2') => ({ access_token, renew_token, expires: new Date(Date.now() + 3600_000).toISOString(), person: { id: ME, email: 'me@example.test' } });
    const hash = (v: unknown) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
    /** A code's row, for a new machine, a browser or an app. */
    const pair = (q: Record<string, any>) => {
      tables.sf_pairings.push({ ...q });
      return { expires: new Date(Date.now() + 600_000).toISOString() };
    };
    const ring = () => tables.sf_keyring.find(mine);
    const skill = (name: string, gone: boolean) => {
      const s = tables.sf_skills.find((x) => x.name === name);
      if (!s) throw new Refused('not_found', gone ? `No skill "${name}". sf skills lists them.` : `No removed skill "${name}".`);
      if (Boolean(s.deleted_at) !== gone) s.deleted_at = gone ? now() : null;
      return { revision: String(s.version) };
    };
    return {
      login_start: () => ({}),
      login_finish: ({ code, ticket }) => {
        if (!code && !ticket) throw new Refused('invalid', 'Signing in takes an email and its code, or a ticket.');
        return signIn('at-new', 'rt-new');
      },
      login_renew: () => signIn(),
      logout: () => ({}),
      keyring_show: () => {
        const k = ring();
        return { keyring: k ? { by_recovery: k.by_recovery, created_at: k.created_at ?? now(), rotated_at: k.rotated_at ?? null, revision: hash(k.by_recovery) } : null };
      },
      keyring_save({ by_recovery, revision }) {
        const k = ring();
        if (!k && !revision) tables.sf_keyring.push({ owner_id: ME, by_recovery, created_at: now() });
        else if (!k || (hash(k.by_recovery) !== hash(by_recovery) && hash(k.by_recovery) !== revision)) throw new Refused('conflict', 'There is a key already, or a newer one. Read it again.');
        else Object.assign(k, { by_recovery, by_passphrase: null, rotated_at: now() });
        return { revision: hash(by_recovery) };
      },
      pair_create: pair,
      pair_claim({ id, auth }) {
        const i = tables.sf_pairings.findIndex((p) => p.id === id && p.auth_hash === hash(auth) && !p.browser);
        if (i < 0) throw new Refused('denied', 'That code is wrong, used or more than 10 minutes old.');
        const [p] = tables.sf_pairings.splice(i, 1);
        return { ticket: `magiclink.${id.slice(0, 8)}`, email: 'me@example.test', wrapped_key: p.wrapped_key ?? null, machine_id: p.machine ?? null };
      },
      trust: ({ browser }) => ({
        browsers: tables.sf_browsers.filter((b) => mine(b) && !b.removed_at && (!browser || b.id === browser)).map(({ removed_at: _, ...b }) => ({ created_at: now(), ...b })),
        tokens: browser ? [] : tables.sf_tokens.filter(mine).map(({ id, name, created_at, last_used_at, scope, app }) => ({ id, name, created_at: created_at ?? now(), last_used_at, scope, app })),
      }),
      trust_browser: pair,
      trust_app: pair,
      trust_token({ name, scope }) {
        const id = randomUUID();
        tables.sf_tokens.push({ id, name, scope: scope ?? null, app: null, created_at: now(), last_used_at: null });
        return { id, name, token: `sft_${id}`, ...(scope && { scope }) };
      },
      trust_rm({ kind, id }) {
        if (kind !== 'browser') tables.sf_tokens = tables.sf_tokens.filter((t) => (kind === 'app' ? t.app : t.id) !== id);
        if (kind !== 'token') Object.assign(tables.sf_browsers.find((b) => b.id === id) ?? {}, { removed_at: now() });
        return {};
      },
      machines_rm({ id }) {
        const m = tables.sf_machines.find((r) => r.id === id && mine(r));
        if (!m) throw new Refused('not_found', 'There is no such machine.');
        m.revoked_at ??= now();
        return {};
      },
      skills(q) {
        const p = page(tables.sf_skills.filter((s) => Boolean(s.deleted_at) === Boolean(q.deleted)).sort((a, b) => (a.name < b.name ? -1 : 1)), q);
        return { skills: p.rows.map(({ body: _, session_id: __, ...s }) => s), ...p.more };
      },
      skills_show({ name, version }) {
        const cur = tables.sf_skills.find((s) => s.name === name);
        if (!cur || (cur.deleted_at && version === undefined)) throw new Refused('not_found', `No skill "${name}". sf skills lists them.`);
        const older = tables.sf_skill_versions.filter((v) => v.name === name).sort((a, b) => b.version - a.version);
        const s = version === undefined || version === cur.version ? cur : older.find((v) => v.version === version);
        if (!s) throw new Refused('not_found', `${name} has no version ${version}.`);
        const { session_id: _, ...skill } = s;
        return { skill: { ...skill, revision: String(cur.version) }, versions: older.map((v) => ({ version: v.version, updated_at: v.updated_at })) };
      },
      skills_save({ name, description, body, machine, revision, replace }) {
        const cur = tables.sf_skills.find((s) => s.name === name);
        const row = { name, description, body, machine_id: machine ?? null, updated_at: now(), deleted_at: null };
        const is = (version: number) => ({ version, revision: String(version) });
        if (cur && !cur.deleted_at && cur.body === body && cur.description === description) return is(cur.version);
        if (!replace && (cur?.version ?? 0) !== Number(revision ?? 0)) throw new Refused('conflict', `${name} is at version ${cur?.version ?? 0}, not ${revision ?? 0}`);
        if (!cur) return tables.sf_skills.push({ ...row, version: 1, created_at: now() }), is(1);
        tables.sf_skill_versions.push({ ...cur });
        return is(Object.assign(cur, row, { version: cur.version + 1 }).version);
      },
      ...Object.fromEntries(OPTIONAL.teams.map((op) => [op, (body: unknown) => around.team.says(op, body)])),
      skills_rm: ({ name }) => skill(name, true),
      skills_restore: ({ name }) => skill(name, false),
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
      sessions_save: ({ sessions }) => each(sessions, ({ id, revision: _, ...given }) => void Object.assign(session(id), given), (s) => s.id),
      live: (q) => ({
        url: `${origin.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=anon&vsn=1.0.0`, ticket: 'at', expires: new Date(Date.now() + 3600_000).toISOString(),
        topics: { ...(q.machine && { machine: `realtime:sf:${q.machine}` }), ...(q.replies && { replies: `realtime:sf-replies:${ME}` }), ...(q.screen && { screen: `realtime:sf-screen:${ME}:${q.screen}` }) },
      }),
      commands_send({ id, target_machine, sender_machine, sender_browser, body, sig, kind, session_id }) {
        if (tables.sf_commands.some((c) => c.id === id)) return {};
        const target = tables.sf_machines.find((m) => m.id === target_machine);
        const why = kind && around.team.refuse.get(kind);
        if (why) throw new Refused('denied', why);
        tables.sf_commands.push({ id, target_machine, sender_machine, ...(sender_browser && { sender_browser }), body, sig, status: 'queued', created_at: now(), updated_at: now(),
          ...(kind && { owner_id: target?.owner_id, kind, session_id, sender_owner: around.team.sender }) });
        return {};
      },
      commands_take({ machine: id, ids, limit = 50 }) {
        machine(id);
        return { commands: tables.sf_commands.filter((c) => c.target_machine === id && c.status === 'queued' && (!ids || ids.includes(c.id))).slice(0, limit).map((c) => {
          const m = c.sender_owner && tables.sf_machines.find((x) => x.id === c.sender_machine);
          const offer = tables.sf_machines.find((x) => x.id === c.target_machine)?.team_offer ?? null;
          return pick({ ...c, ...(c.sender_owner && { sender: { email: 'ben@example.test', machine: m?.name, machine_id: m?.id, device_key: m?.device_key, seal_key: m?.seal_key, allowed: around.team.allowed,
            answers: around.team.allowed && c.kind === 'send' && around.team.answers, why: around.team.allowed ? null : 'Not allowed: sf:SendMessage', team: around.team.through, offer } }) });
        }) };
      },
      commands_done({ id, status, ...result }) {
        const c = tables.sf_commands.find((x) => x.id === id && x.status === 'queued');
        if (!c) return { changed: false };
        if (status === 'withdrawn') tables.sf_commands = tables.sf_commands.filter((x) => x !== c);
        else Object.assign(c, { status, ...result, updated_at: now() });
        return { changed: true };
      },
      live_send({ events }) {
        for (const e of events) {
          if (e.reader && around.team.gone.has(e.reader)) throw new Refused('denied', 'That reader is no teammate.');
          if (!tables.sf_live.some((x) => x.id === e.id)) tables.sf_live.push({ ...e, seq: Math.max(0, ...tables.sf_live.map((x) => x.seq)) + 1, created_at: now() });
        }
        return {};
      },
      replies(q) {
        const commands = q.next ? [] : tables.sf_commands.filter((c) => q.commands?.includes(c.id)).map((c) => pick(c));
        let found = tables.sf_live.filter((e) => (q.reader_machine ? e.reader_machine === q.reader_machine && (!q.sessions || q.sessions.includes(e.session_id)) : !e.reader && q.sessions?.includes(e.session_id))
          && (!q.machine || e.machine_id === q.machine)).sort((a, b) => a.seq - b.seq);
        if (q.last === 0) return { commands, events: [], seq: found.at(-1)?.seq ?? 0 };
        found = found.filter((e) => e.seq > (q.after ?? 0) && e.seq < (q.before ?? Infinity));
        if (q.last !== undefined) found = [...new Set(found.map((e) => e.session_id))].flatMap((s) => found.filter((e) => e.session_id === s).slice(-q.last!)).sort((a, b) => a.seq - b.seq);
        const p = page(found, { next: q.next });
        return { commands, events: p.rows.map((e) => pick(e)), ...p.more };
      },
      doctor: () => ({ warnings: around.storage.public ? ['Files in the cloud can be downloaded by anyone: close them.'] : [] }),
      access: () => ({
        user: { id: ME, email: 'me@example.test' }, people: around.team.directory.people, teams: around.team.directory.teams,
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
    };
  };

  /** The answer to a request that is for the API, or undefined. */
  return (method: string, url: URL, raw: unknown): Response | undefined => {
    const say = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    // At the root of its address, and where a Supabase project has it: machines that signed in before addresses go there.
    const at = url.pathname.startsWith('/functions/v1/sf-api/') ? '/functions/v1/sf-api' : '';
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
      return say(200, { api: API, provider: 'fake', package: 'session-foundry-provider-fake', version: '0.0.0', base: `${url.origin}${at}/v1/`, operations: [...new Set([...REQUIRED, ...Object.keys(known)])] });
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
