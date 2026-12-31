import { NEEDS_SETUP } from '../src/sync/supabase.js';
import { fakeApi } from './fake-api.js';

/**
 * A tiny in-memory stand-in for Supabase's REST API, enough for sf's own
 * queries, and its Storage API. No RLS: tests that need it check the SQL separately.
 */
export function fakeSupabase(maxRows = 1000) {
  const tables: Record<string, any[]> = { sf_sessions: [], sf_messages: [], sf_steps: [], sf_machines: [], sf_commands: [], sf_browsers: [], sf_live: [], sf_files: [], sf_tokens: [], sf_skills: [], sf_skill_versions: [] };
  const pk: Record<string, string[]> = {
    sf_sessions: ['id'],
    sf_messages: ['session_id', 'seq'],
    sf_steps: ['session_id', 'seq'],
    sf_machines: ['id'],
    sf_commands: ['id'],
    sf_browsers: ['id'],
    sf_live: ['id'],
    sf_files: ['id'],
    sf_tokens: ['id'],
    sf_skills: ['name'],
    sf_skill_versions: ['name', 'version'],
  };
  /** Storage: path within the bucket -> bytes. */
  const files = new Map<string, Buffer>();
  /** Whether the bucket was made public in the dashboard. */
  const storage = { public: false };
  /** Teams: what sf_directory answers, and which (session, action) sf_team_read allows, with the owner it gives (null: refused); your own unless refused. */
  const team = {
    directory: { people: {}, teams: {} } as any,
    reads: new Map<string, string | null>(),
    /** Teammates' commands: who the caller is to sf_team_command, and what it refuses (by kind). */
    sender: 'user-2',
    refuse: new Map<string, string>(),
    /** Teammates who left: nothing is written for them any more. */
    gone: new Set<string>(),
    /** Whether sf_command_sender says the sender still may, and the team that lets them; the offer is the target's own row's (team_offer). */
    allowed: true,
    through: 'eeeeeeee-0000-4000-8000-00000000000e' as string | null,
    /** Whether it says their message may answer a question (they have sf:Approve there). */
    answers: false,
  };
  /** sf_count_call: what this minute's count stands at. */
  const calls = { count: 0 };
  /** sf_actions: some of the actions a team's roles can name. */
  const actions = ['sf:ListSessions', 'sf:ReadSession', 'sf:ReadTranscript', 'sf:ReadFiles', 'sf:SendMessage', 'sf:ListMachines', 'sf:ReadSkill', 'sf:ManageMembers'];
  /** sf_save's answer; the SQL itself is tested in teams.test.ts. */
  const saved = (b: any) => (b.session === 'gone' ? { error: 'No saved chat gone.' } : { id: b.session ?? 'web1', title: b.title, added: b.events.length });
  const requests: { method: string; url: string; body?: any }[] = [];
  const api = fakeApi(tables, files, { team, storage }, maxRows);
  const cmp = (a: any, b: string) => (typeof a === 'number' ? a - Number(b) : String(a ?? '').localeCompare(b));
  const filter = (rows: any[], params: URLSearchParams) => {
    let out = rows;
    for (const [k, v] of params) {
      if (['select', 'order', 'limit', 'offset', 'on_conflict'].includes(k)) continue;
      if (k === 'or') {
        // or=(a.is.null,b.eq.x,and(c.eq.y,d.gt.1)): any of them.
        const list = (x: string) => x.match(/and\([^)]*\)|[^,]+/g) ?? [];
        const one = (r: any, x: string): boolean => {
          if (x.startsWith('and(')) return list(x.slice(4, -1)).every((y) => one(r, y));
          const [col, op, ...val] = x.split('.');
          return op === 'not' ? r[col] != null : op === 'is' ? r[col] == null : op === 'lt' ? r[col] != null && cmp(r[col], val.join('.')) < 0 : op === 'gt' ? r[col] != null && cmp(r[col], val.join('.')) > 0 : String(r[col]) === val.join('.');
        };
        out = out.filter((r) => list(v.replace(/^\(|\)$/g, '')).some((x) => one(r, x)));
        continue;
      }
      const [op, ...rest] = v.split('.');
      const val = rest.join('.');
      out = out.filter((r) => {
        // Rows written without an owner are the signed-in user's (user-1), as owner_id's default makes them.
        if (k === 'owner_id' && r[k] === undefined) return op === 'eq' && val === 'user-1';
        switch (op) {
          case 'eq':
            return String(r[k]) === val;
          case 'neq':
            return String(r[k]) !== val;
          case 'is':
            return r[k] == null;
          case 'not':
            return r[k] != null; // only not.is.null is used
          case 'gt':
            return r[k] != null && cmp(r[k], val) > 0;
          case 'lt':
            return r[k] != null && cmp(r[k], val) < 0;
          case 'gte':
            return r[k] != null && cmp(r[k], val) >= 0;
          case 'like':
            return new RegExp(`^${val.split('*').map((x) => x.replace(/[.?+^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(String(r[k] ?? ''));
          case 'in':
            return val.replace(/^\(|\)$/g, '').split(',').map((x) => x.replace(/^"|"$/g, '')).includes(String(r[k]));
          default:
            return true;
        }
      });
    }
    const order = params.get('order');
    if (order) {
      out = [...out].sort((a, b) => {
        for (const field of order.split(',')) {
          const [col, dir] = field.split('.');
          if (a[col] !== b[col]) return (a[col] < b[col] ? -1 : 1) * (dir === 'desc' ? -1 : 1);
        }
        return 0;
      });
    }
    const offset = Number(params.get('offset') ?? 0);
    const limit = params.get('limit') ? Number(params.get('limit')) : Infinity;
    return out.slice(offset, offset + limit);
  };
  const impl = (async (input: any, init: any) => {
    const url = new URL(String(input));
    // No Realtime here: a WebSocket that asks is refused, and sf falls back to asking every second.
    if (url.pathname.startsWith('/realtime/')) return new Response('', { status: 404 });
    const binary = init?.body instanceof Uint8Array;
    const body = init?.body && !binary ? JSON.parse(init.body) : undefined;
    requests.push({ method: init.method, url: url.pathname + url.search, body });
    const said = api(init.method, url, init.body);
    if (said) return said;
    const ok = (data: unknown) => new Response(data === undefined ? '' : JSON.stringify(data), { status: 200 });
    // PostgREST caps table-valued function results just like ordinary reads.
    const page = (rows: any[]) => {
      const result = filter(rows, url.searchParams).slice(0, maxRows);
      const response = ok(result);
      if (new Headers(init.headers).get('prefer') === 'count=exact') {
        const from = Number(url.searchParams.get('offset') ?? 0);
        url.searchParams.delete('limit');
        url.searchParams.delete('offset');
        const range = result.length ? `${from}-${from + result.length - 1}` : '*';
        response.headers.set('content-range', `${range}/${filter(rows, url.searchParams).length}`);
      }
      return response;
    };
    if (url.pathname === '/auth/v1/token') return ok({ access_token: 'at', refresh_token: 'rt2', expires_in: 3600, user: { id: 'user-1' } });
    if (url.pathname === '/auth/v1/user') return ok({ id: 'user-1', email: 'me@example.test' });
    // A session of its own for sf-api's long-lived tokens, as Auth's admin magic link and verify make one.
    if (url.pathname === '/auth/v1/admin/generate_link') return ok({ hashed_token: 'hashed', verification_type: 'magiclink' });
    if (url.pathname === '/auth/v1/verify') {
      // Shaped like Supabase's: a JWT whose session_id names the new session.
      const jwt = ['{"alg":"none"}', '{"sub":"user-1","session_id":"sess-own"}'].map((x) => Buffer.from(x).toString('base64url')).join('.') + '.sig';
      return ok({ access_token: jwt, refresh_token: 'rt-own', expires_in: 3600, user: { id: 'user-1' } });
    }
    if (url.pathname.startsWith('/storage/v1/object/sign/sf-traces/')) {
      const name = url.pathname.slice('/storage/v1/object/sign/sf-traces/'.length);
      return files.has(name) ? ok({ signedURL: `/object/sign/sf-traces/${name}?token=t` }) : new Response('{}', { status: 400 });
    }
    if (url.pathname === '/rest/v1/rpc/sf_recent_live') {
      return page(body.sessions.flatMap((id: string) => tables.sf_live.filter((r) => r.session_id === id
        && (!r.reader || r.reader_machine === body.machine) && (!r.owner_id || r.owner_id === 'user-1')).slice(-30)));
    }
    if (url.pathname === '/rest/v1/rpc/sf_prune') {
      const r = tables.sf_sessions.find((r) => r.id === body.session);
      if (!r || r[body.finished ? 'prune_chunks' : 'chunks'] !== body.expected) return ok(false);
      if (body.finished) r.prune_chunks = null;
      else if (!r.prune_chunks && JSON.parse(r.meta.slice(3)).local) Object.assign(r, { prune_chunks: r.chunks, chunks: null });
      else return ok(false);
      return ok(true);
    }
    if (url.pathname === '/rest/v1/rpc/sf_replace_messages') {
      tables.sf_messages = tables.sf_messages.filter((m) => !body.sessions.includes(m.session_id)).concat(body.items);
      return ok(undefined);
    }
    if (url.pathname === '/rest/v1/rpc/sf_save') return ok(saved(body));
    if (url.pathname === '/rest/v1/rpc/sf_setup_version') return ok(NEEDS_SETUP);
    if (url.pathname === '/rest/v1/rpc/sf_count_call') return ok(++calls.count);
    if (url.pathname === '/rest/v1/rpc/sf_actions') return ok(actions);
    // A message the caller may not read is not in the table here, as row-level security would have it.
    if (url.pathname === '/rest/v1/rpc/sf_readable_sessions') return ok(body.sessions.filter((id: string) => tables.sf_messages.some((m) => m.session_id === id)).map((id: string) => ({ id })));
    if (url.pathname === '/rest/v1/rpc/sf_directory') return ok(team.directory);
    if (url.pathname === '/rest/v1/rpc/sf_team_read') {
      const key = `${body.session} ${body.act}`;
      const owner = tables.sf_sessions.find((s) => s.id === body.session)?.owner_id ?? 'user-1';
      return ok(team.reads.has(key) ? team.reads.get(key) : owner === 'user-1' ? owner : null);
    }
    if (url.pathname === '/rest/v1/rpc/sf_team_command') {
      const why = team.refuse.get(body.kind);
      if (why) return ok({ error: why });
      const target = tables.sf_machines.find((m) => m.id === body.target);
      tables.sf_commands.push({ id: body.id, owner_id: target?.owner_id, target_machine: body.target, sender_machine: body.sender, body: body.body, sig: body.sig, kind: body.kind, session_id: body.session, sender_owner: team.sender, status: 'queued', created_at: new Date().toISOString() });
      return ok({ queued: body.id });
    }
    if (url.pathname === '/rest/v1/rpc/sf_command_sender') {
      const c = tables.sf_commands.find((x) => x.id === body.command && x.sender_owner);
      if (!c) return new Response(JSON.stringify({ message: 'sf_not_found: no such command' }), { status: 400 });
      const m = tables.sf_machines.find((x) => x.id === c.sender_machine);
      const offer = tables.sf_machines.find((x) => x.id === c.target_machine)?.team_offer ?? null;
      return ok({ email: 'ben@example.test', machine: m?.name, machine_id: m?.id, device_key: m?.device_key, seal_key: m?.seal_key, allowed: team.allowed, answers: team.allowed && c.kind === 'send' && team.answers, why: team.allowed ? null : 'Not allowed: sf:SendMessage', team: team.through, offer });
    }
    // A private bucket doesn't exist to a stranger.
    if (url.pathname.startsWith('/storage/v1/object/public/')) return new Response(JSON.stringify({ statusCode: '404', message: storage.public ? 'Object not found' : 'Bucket not found' }), { status: 400 });
    if (url.pathname.startsWith('/storage/v1/object/')) {
      const rest = url.pathname.slice('/storage/v1/object/'.length);
      const missing = () => new Response(JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }), { status: 400 });
      if (init.method === 'DELETE' && rest === 'sf-traces') {
        for (const p of body.prefixes) files.delete(p);
        return ok([]);
      }
      const name = rest.replace(/^sf-traces\//, '');
      if (init.method === 'POST') {
        if (files.has(name)) return new Response(JSON.stringify({ statusCode: '409', message: 'The resource already exists' }), { status: 400 });
        files.set(name, Buffer.from(init.body));
        return ok({ Key: name });
      }
      const data = files.get(name);
      return data ? new Response(new Uint8Array(data), { status: 200 }) : missing();
    }
    if (url.pathname === '/rest/v1/rpc/sf_skill_save') {
      // As setup/supabase/schema.sql's sf_skill_save does it, for one user.
      const cur = tables.sf_skills.find((x) => x.name === body.skill_name);
      const fail = (message: string) => new Response(JSON.stringify({ message }), { status: 400 });
      if (body.base != null && (cur?.version ?? 0) !== body.base) return fail(`sf_skill_conflict: ${body.skill_name} is at version ${cur?.version ?? 0}, not ${body.base}`);
      const now = new Date().toISOString();
      const row = { name: body.skill_name, description: body.skill_description ?? '', body: body.skill_body, machine_id: body.machine, session_id: body.session, updated_at: now, deleted_at: null };
      if (!cur) {
        tables.sf_skills.push({ ...row, version: 1, created_at: now });
        return ok(1);
      }
      if (!cur.deleted_at && cur.body === row.body && cur.description === row.description) return ok(cur.version);
      tables.sf_skill_versions.push({ name: cur.name, version: cur.version, description: cur.description, body: cur.body, machine_id: body.machine, session_id: cur.session_id, updated_at: cur.updated_at });
      Object.assign(cur, row, { version: cur.version + 1 });
      tables.sf_skill_versions = tables.sf_skill_versions.filter((v) => v.name !== cur.name || v.version > cur.version - 21);
      return ok(cur.version);
    }
    if (url.pathname === '/rest/v1/rpc/sf_hybrid_search') {
      // Keyword mode only, roughly as Postgres does it: a message (or the
      // session's title, folder and branch) holding every word of the query.
      const terms: string[] = String(body.query_text).toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
      const has = (text: string) => terms.length > 0 && terms.every((t) => text.toLowerCase().includes(t));
      const text = (stored: string, ...keys: string[]) => (stored?.startsWith('p1.') ? keys.map((k) => JSON.parse(stored.slice(3))[k] ?? '').join(' ') : '');
      const hits = new Map<string, any>();
      for (const s of tables.sf_sessions) if (has(text(s.meta, 'title', 'cwd', 'gitBranch'))) hits.set(s.id, { session_id: s.id, seq: -1, role: 'title' });
      for (const m of tables.sf_messages) {
        if (!hits.has(m.session_id) && has(text(m.body, 'text'))) hits.set(m.session_id, { session_id: m.session_id, seq: m.seq, role: JSON.parse(m.body.slice(3)).role });
      }
      const matches = (s: any) => !s.deleted_at && (!body.filter_agent || body.filter_agent === s.agent)
        && (!body.filter_account || body.filter_account === s.account) && (!body.filter_machines || body.filter_machines.includes(s.machine_id));
      const ids = new Set(tables.sf_sessions.filter(matches).map((s) => s.id));
      return page([...hits.values()].filter((h) => ids.has(h.session_id)).slice(0, body.match_count).map((h, i) => ({ ...h, score: 1 / (61 + i), keyword_rank: i + 1, semantic_rank: null, snippet: '' })));
    }
    if (url.pathname.startsWith('/functions/')) return new Response('{"message":"Function not found"}', { status: 404 });
    const table = url.pathname.replace('/rest/v1/', '');
    const rows = tables[table];
    if (init.method === 'GET') return page(rows);
    if (init.method === 'POST') {
      const prefer = new Headers(init.headers).get('prefer') ?? '';
      for (const r of [body].flat()) {
        const i = rows.findIndex((x) => pk[table].every((k) => x[k] === r[k]));
        const now = new Date().toISOString();
        if (i >= 0 && !/resolution=/.test(prefer)) return new Response(JSON.stringify({ code: '23505', message: 'duplicate key value violates unique constraint' }), { status: 409 });
        if (i >= 0 && /ignore-duplicates/.test(prefer)) continue;
        if (i >= 0) rows[i] = { ...rows[i], ...r };
        else if (table === 'sf_live') rows.push({ ...r, seq: Math.max(0, ...tables.sf_live.map((x) => x.seq)) + 1, created_at: now });
        else if (table === 'sf_commands') rows.push({ status: 'queued', created_at: now, updated_at: now, ...r });
        else if (table === 'sf_tokens') rows.push({ id: crypto.randomUUID(), ...r });
        else rows.push({ ...r });
      }
      return ok(undefined);
    }
    if (init.method === 'PATCH') {
      for (const r of filter(rows, url.searchParams)) Object.assign(r, body);
      return ok(undefined);
    }
    if (init.method === 'DELETE') {
      const gone = new Set(filter(rows, url.searchParams));
      tables[table] = rows.filter((r) => !gone.has(r));
      return ok([...gone]);
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { tables, files, storage, requests, impl, team, calls };
}
