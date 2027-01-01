// The sf API (api/openapi.json in the repository) on Supabase: what sf calls, under /functions/v1/sf-api/v1.
// Most operations are database functions (sf_api_<operation> in schema.sql), and sf calls those by themselves:
// discovery gives that shorter way. Here is what a function in the database can't do, which is signing in and
// ending sign-ins (Supabase Auth) and the vector of a search by meaning, and the same operations for a caller
// with a long-lived token, which only this function can turn into a sign-in.

type Json = Record<string, any>;
export interface Env {
  url: string;
  /** The project's own domain, where it has one: sf and the web app send a sign-in only to the site they were given. */
  site?: string;
  /** Set up by whoever runs it, not by the people who use it: discovery then names no package, so that none of them is told to update it. */
  hosted?: boolean;
  anonKey: string;
  /** Only for a new machine's code and for long-lived tokens: making them, and reading the session each one keeps. */
  serviceKey?: string;
  /** Where the request that is being answered came from. */
  from?: string;
  /** A query's vector for search (Supabase's built-in gte-small); without it, search is by keywords. */
  embed?: (text: string) => Promise<number[]>;
  /** sf's redactor, over every string in a JSON value. Without it nothing can be saved. */
  redact?: (value: unknown) => Promise<any>;
}

/** The headers that act as a key. Only a legacy key is a JWT; Supabase refuses a new one as a Bearer token. */
export const asKey = (key: string): Record<string, string> => (key.startsWith('eyJ') ? { apikey: key, authorization: `Bearer ${key}` } : { apikey: key });

export const DISCOVERY = '.well-known/session-foundry.json';
/** Put in by sf setup as it deploys this. */
const VERSION = '{{version}}';

/** Answered by the database alone. */
const DIRECT = [
  'keyring_show', 'keyring_save', 'machines', 'machines_save', 'beat', 'ls', 'sessions_save', 'rm', 'restore', 'sync_prune', 'access',
  'store_write', 'store_read', 'commands_send', 'commands_take', 'commands_done', 'live_send', 'replies', 'files', 'doctor',
  'pair_create', 'trust', 'trust_browser', 'trust_app', 'trust_rm',
  'team', 'team_invite', 'team_join', 'team_put_team', 'team_put_project', 'team_put_session', 'team_put_group', 'team_put_role',
  'team_put_policy', 'team_put_machine', 'team_grant', 'team_rm_team', 'team_rm_member', 'team_rm_group', 'team_rm_role',
  'team_rm_project', 'team_rm_policy', 'team_check', 'team_log',
  'skills', 'skills_show', 'skills_rm', 'skills_restore', 'app_now', 'app_session', 'app_activity', 'app_projects',
];
const HERE = ['login_start', 'login_finish', 'login_renew', 'logout', 'machines_rm', 'store_search', 'files_put', 'files_get', 'files_rm', 'live', 'pair_claim', 'trust_token', 'skills_save'];
/** The agents' door, which index.ts answers. An agent's program may send more at once than sf does. */
const DOOR = ['mcp', 'save', 'telemetry'];
export const MAX_DOOR = 5_000_000;
/**
 * What a long-lived token may ask: exactly what the operations in index.ts give it. It may be where others can read
 * it, so all it changes here is what it saves, and doesn't see keys, the trash, the steps between messages or who is in a team.
 */
const FOR_TOKENS: Record<string, (given: Json) => Json> = {
  machines: (given) => ({ ...given, whose: 'mine', fields: only(given.fields, ['name', 'platform', 'last_seen', 'cpus', 'load1', 'mem_free_pct']) }),
  ls: (given) => {
    if (given.deleted) throw new No('denied', 'A token does not see the trash.');
    // It would tell of a session it may not read that its agent asked something.
    if (given.needs) throw new No('denied', 'A token does not see what a session waits for.');
    return { ...given, fields: only(given.fields, TOKEN_SESSION) };
  },
  store_read: (given) => {
    if (given.what !== 'messages') throw new No('denied', 'A token reads the messages of a session. Read the rest on a machine signed in to sf.');
    return given;
  },
  store_search: (given) => given,
  files: (given) => given,
  files_get: (given) => given,
  skills: (given) => {
    if (given.deleted) throw new No('denied', 'A token does not see removed skills.');
    return given;
  },
  skills_show: (given) => given,
  mcp: (given) => given,
  save: (given) => given,
  telemetry: (given) => given,
};
const TOKEN_SESSION = [
  'owner_id', 'team_id', 'project', 'machine_id', 'agent', 'account', 'native_id', 'meta', 'state', 'state_at',
  'progress', 'progress_at', 'line_count', 'created_at', 'updated_at', 'synced_at',
];
const only = (asked: unknown, may: string[]) => (Array.isArray(asked) ? asked.filter((f) => may.includes(f)) : may);
const MAX_REQUEST = 2_000_000;

const STATUS = { invalid: 400, signed_out: 401, denied: 403, not_found: 404, too_large: 413, busy: 429, unsupported: 501 };
/** An answer that is no success, thrown from wherever it is found. */
export class No extends Error {
  constructor(readonly code: keyof typeof STATUS, message: string, readonly after?: string | null) {
    super(message);
  }
}

/** Where whoever asks reaches the project, for every address it gives them. */
const siteOf = (env: Env) => env.site ?? env.url;

function discovery(env: Env) {
  return {
    api: 1, provider: 'supabase', ...(!env.hosted && { package: 'session-foundry-provider-supabase' }), version: VERSION.startsWith('{') ? 'unknown' : VERSION,
    base: `${siteOf(env)}/functions/v1/sf-api/v1/`, operations: [...HERE, ...DOOR, ...DIRECT],
    routes: [{ base: `${siteOf(env)}/rest/v1/rpc/sf_api_`, headers: { apikey: env.anonKey }, operations: DIRECT }],
  };
}

/**
 * Who is asking, by address. Supabase's own servers write both, whatever the caller sent under these names: the
 * first is theirs alone, and in the second they add theirs at the end.
 */
const callerOf = (h: Headers) => h.get('cf-connecting-ip') ?? h.get('x-forwarded-for')?.split(',').pop()?.trim() ?? undefined;

/**
 * Auth counts tries by address, and all of these reach it from this function's: without the caller's, one person
 * trying again and again would use up everyone's. It believes one only with a secret key of the new kind, and once
 * the project allows it (forwardAddresses in provision.ts); otherwise it counts as before.
 */
const signingIn = (env: Env): Record<string, string> =>
  env.from && env.serviceKey?.startsWith('sb_secret_') ? { apikey: env.serviceKey, 'sb-forwarded-for': env.from } : { apikey: env.anonKey };

/** A call to Supabase Auth: its answer, or undefined where it refuses. That it is busy or doesn't work is no refusal. */
async function auth(env: Env, path: string, o: { body?: Json; authz?: string; refused?: (words: string) => boolean } = {}): Promise<any> {
  const res = await fetch(`${env.url}/auth/v1/${path}`, {
    method: path === 'user' ? 'GET' : 'POST',
    headers: { ...(o.authz ? { apikey: env.anonKey, authorization: o.authz } : signingIn(env)), 'content-type': 'application/json' },
    body: o.body && JSON.stringify(o.body),
  });
  const text = await res.text();
  if (res.ok) return text ? JSON.parse(text) : {};
  if (res.status === 429) throw new No('busy', 'Too many sign-ins for now. Wait a minute and try again.', res.headers.get('retry-after') ?? '60');
  if (res.status < 500 || o.refused?.(text)) return undefined;
  throw new Error(`Auth ${path.split('?')[0]}: ${res.status}`);
}

const signIn = (s: Json, user = s.user) => ({
  access_token: s.access_token, renew_token: s.refresh_token,
  expires: new Date(s.expires_at ? s.expires_at * 1000 : Date.now() + (s.expires_in ?? 3600) * 1000).toISOString(),
  person: { id: user.id, ...(user.email && { email: user.email }) },
});

/** Ways to sign in that Supabase Auth has under another name: those it does not know itself. */
const OTHERS: Record<string, string> = { claude: 'custom:claude' };
const verify = (env: Env, body: Json) => auth(env, 'verify', { body });
const words = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/**
 * What the person typed: the code, or the link that Supabase's own emails have in its place. The link is read
 * and never opened. One that was opened already led to an address with the sign-in itself after its #.
 */
async function finish(env: Env, given: Json): Promise<Json> {
  const [ticket, code, email] = [words(given.ticket), words(given.code), words(given.email)];
  let s: any;
  if (ticket) {
    // <type>.<hash>, from pair_claim.
    const dot = ticket.indexOf('.');
    s = dot > 0 && (await verify(env, { type: ticket.slice(0, dot), token_hash: ticket.slice(dot + 1) }));
  } else if (words(given.verifier)) {
    s = await auth(env, 'token?grant_type=pkce', { body: { auth_code: code, code_verifier: words(given.verifier) } });
  } else if (/^https?:\/\//i.test(code)) {
    const link = URL.canParse(code) ? new URL(code) : undefined;
    const after = new URLSearchParams(link?.hash.slice(1));
    const access_token = after.get('access_token');
    const refresh_token = after.get('refresh_token');
    if (access_token && refresh_token) {
      const user = await auth(env, 'user', { authz: `Bearer ${access_token}` });
      s = user && { access_token, refresh_token, expires_in: Number(after.get('expires_in')) || undefined, user };
    } else {
      const hash = link?.searchParams.get('token_hash') ?? link?.searchParams.get('token');
      if (!hash) throw new No('invalid', 'That is not the link from the sign-in email. Copy it there again (right-click, Copy Link).');
      s = await verify(env, { type: link!.searchParams.get('type') ?? 'email', token_hash: hash });
    }
  } else {
    if (!email || !code) throw new No('invalid', 'Signing in takes an email and its code, or a ticket.');
    s = await verify(env, { type: 'email', email, token: code.replace(/\s/g, '') });
  }
  if (!s?.access_token) throw new No('denied', 'That code is wrong, used or too old. Run sf login again for a new one.');
  return signIn(s);
}

/** A record holds some of what was said (its last message, its plan): not for a token that may list a session and not read it. */
async function unsaid(env: Env, listed: Json, authz: string): Promise<Json> {
  const ids = listed.sessions.filter((s: Json) => s.meta || s.progress).map((s: Json) => s.id);
  if (!ids.length) return listed;
  const said = await database(env, 'access', JSON.stringify({ sessions: ids }), authz, null);
  if (!said.ok) throw new Error(`access: ${said.status}`);
  const may = new Set((await said.json()).sessions);
  for (const s of listed.sessions.filter((x: Json) => !may.has(x.id))) {
    delete s.progress;
    if (!s.meta) continue;
    const { lastMessage: _, ...meta } = JSON.parse(s.meta.slice('p1.'.length));
    s.meta = `p1.${JSON.stringify(meta)}`;
  }
  return listed;
}

/**
 * A new machine's code, spent: it isn't signed in yet, so this asks as the service role. What signs it in is a magic-link
 * token for the code's owner, made with Auth's admin API, which sends no email; so the sign-in is the machine's own. A code
 * from sf setup names an email in place of an owner, and this makes the account, if the project lets that email have one.
 */
async function claim(env: Env, given: Json): Promise<Json> {
  const [id, proof] = [words(given.id), words(given.auth)];
  if (!/^[0-9a-f]{32}$/.test(id) || !/^[0-9a-f]{64}$/.test(proof)) throw new No('invalid', 'That is not a one-time code (another version of sf made it; run sf upgrade).');
  const key = env.serviceKey;
  if (!key) throw new Error('pair_claim: no service role key');
  const call = async (path: string, body?: Json) => {
    const res = await fetch(env.url + path, {
      method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
      headers: { ...asKey(key), 'content-type': 'application/json' },
    });
    if (!res.ok) throw new Error(`${path.split('?')[0]}: ${res.status}`);
    return res.json();
  };
  const [row] = await call('/rest/v1/rpc/sf_pair_claim', { p_id: id, p_auth: proof });
  // One answer for wrong, used and old codes, so a guess learns nothing.
  if (!row?.owner_id && !row?.email) throw new No('denied', 'That code is wrong, used or more than 10 minutes old.');
  const email = row.owner_id ? (await call(`/auth/v1/admin/users/${row.owner_id}`)).email : row.email;
  if (!email) throw new Error('pair_claim: the owner has no email');
  const link = await call('/auth/v1/admin/generate_link', { type: 'magiclink', email });
  // Auth answers with the token at the top level; supabase-js wraps it in properties.
  const p = link?.properties ?? link;
  if (!p?.hashed_token) throw new Error('pair_claim: no sign-in token');
  return { ticket: `${p.verification_type ?? 'magiclink'}.${p.hashed_token}`, email, wrapped_key: row.wrapped_key, machine_id: row.machine_id };
}

/** The database function of that name, as the caller. Its answer goes back as it is, with the status it gave. */
const database = (env: Env, op: string, body: string, authz: string, trace: string | null) => rpc(env, `sf_api_${op}`, body, authz, trace);
function rpc(env: Env, fn: string, body: string, authz: string, trace: string | null): Promise<Response> {
  return fetch(`${env.url}/rest/v1/rpc/${fn}`, {
    method: 'POST', body,
    headers: { apikey: env.anonKey, authorization: authz, 'content-type': 'application/json', ...(trace && { traceparent: trace }) },
  });
}

/** A call to Storage, as the caller unless `key` is given. */
async function storage(env: Env, method: string, path: string, body: Json, authz: string, key?: string): Promise<{ status: number; body: any }> {
  const as = key ? asKey(key) : { apikey: env.anonKey, authorization: authz };
  const res = await fetch(`${env.url}/storage/v1/object/${path}`, { method, headers: { ...as, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const said = await res.json().catch(() => undefined);
  // It often answers 400 and puts the real status in the body.
  return { status: res.ok ? res.status : Number(said?.statusCode) || res.status, body: said };
}
const BUCKET = 'sf-traces';
const GET_SECONDS = 60;
const PUT_SECONDS = 7200; // Supabase's own, for a link to put a file

/** Files, once the database has said whose folder it is and which names the caller may have there. */
async function files(env: Env, op: string, given: Json, may: Json, authz: string): Promise<Json> {
  const at = (name: string) => `${may.owner}/${given.session_id}/${given.what === 'documents' ? 'files/' : ''}${name}`;
  const until = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  if (op === 'files_rm') {
    const gone = (given.names as string[]).filter((n) => !may.kept.includes(n));
    const said = gone.length ? await storage(env, 'DELETE', BUCKET, { prefixes: gone.map(at) }, authz) : { status: 200 };
    if (said.status >= 300) throw new Error(`Storage: ${said.status}`);
    return { kept: may.kept };
  }
  if (!may.names.length) return { links: [] };
  if (op === 'files_get') {
    // The database allowed these, a teammate's among them, whose folder the caller's own sign-in doesn't open.
    const said = await storage(env, 'POST', `sign/${BUCKET}`, { expiresIn: GET_SECONDS, paths: may.names.map(at) }, authz, env.serviceKey);
    if (said.status >= 300) throw new Error(`Storage: ${said.status}`);
    const links = said.body.map((l: Json, i: number) => ({ name: may.names[i], url: l.signedURL && `${siteOf(env)}/storage/v1${l.signedURL}` }));
    if (links.some((l: Json) => !l.url)) throw new No('not_found', 'That file is not in the cloud.');
    return { links, expires: until(GET_SECONDS) };
  }
  const links = await Promise.all(may.names.map(async (name: string) => {
    const said = await storage(env, 'POST', `upload/sign/${BUCKET}/${at(name)}`, {}, authz);
    if (said.status === 409) return undefined; // it is there
    if (said.status >= 300) throw new Error(`Storage: ${said.status}`);
    return { name, url: `${siteOf(env)}/storage/v1${said.body.url}`, headers: { 'content-type': 'application/octet-stream' } };
  }));
  return { links: links.filter(Boolean), expires: until(PUT_SECONDS) };
}

/**
 * Supabase Realtime. The ticket is the caller's own sign-in: whether it may join a topic is for the policies on
 * realtime.messages to say (schema.sql); that it is a sign-in at all, the database has said (run).
 */
async function live(env: Env, given: Json, authz: string): Promise<Json> {
  const ticket = authz.slice('Bearer '.length);
  let who: Json;
  try {
    who = JSON.parse(atob(ticket.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
  } catch {
    throw new Error('live: the access token is no JWT');
  }
  // The person's own channel, and one for each team they are in: the database lists those it lets them listen to.
  const moved: string[] = given.moved ? await rpc(env, 'app_topics', '{}', authz, null).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`app_topics: ${r.status}`)))) ?? [] : [];
  return {
    url: `${siteOf(env).replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(env.anonKey)}&vsn=1.0.0`,
    ticket, expires: new Date(who.exp * 1000).toISOString(),
    topics: {
      ...(given.machine && { machine: `realtime:sf:${given.machine}` }),
      ...(given.replies && { replies: `realtime:sf-replies:${who.sub}` }),
      ...(given.screen && { screen: `realtime:sf-screen:${who.sub}:${given.screen}` }),
      ...Object.fromEntries(moved.map((t) => [t.startsWith('app-team:') ? `moved:${t.slice('app-team:'.length)}` : 'moved', `realtime:${t}`])),
    },
  };
}

async function run(req: Request, project: Env, op: string, o: Way): Promise<Response> {
  const env = { ...project, from: callerOf(req.headers) };
  if (req.method !== 'POST' || ![HERE, DOOR, DIRECT].some((ops) => ops.includes(op))) throw new No('unsupported', `This provider has no ${op}.`);
  const raw = new Uint8Array(await req.arrayBuffer());
  const most = DOOR.includes(op) ? MAX_DOOR : MAX_REQUEST;
  if (raw.length > most) throw new No('too_large', `The request is over ${most / 1e6} MB. Send it in parts.`);
  const text = new TextDecoder().decode(raw);
  let given: Json;
  try {
    given = JSON.parse(text);
  } catch {
    throw new No('invalid', 'The request is not JSON.');
  }
  if (!given || typeof given !== 'object') throw new No('invalid', 'The request is not a JSON object.');

  if (op === 'login_start') {
    const email = words(given.email);
    // Back to a page: Auth sends the browser there with a code that only who has the challenge's verifier can use.
    const [redirect, challenge] = [words(given.redirect), words(given.challenge)];
    if (given.with !== undefined || redirect) {
      if (!URL.canParse(redirect) || !/^[\w-]{43}$/.test(challenge)) throw new No('invalid', 'Coming back to a page takes its address and a PKCE challenge.');
    }
    if (given.with !== undefined) {
      if (!/^[a-z0-9_-]+$/.test(words(given.with))) throw new No('invalid', 'That is no way to sign in.');
      const to = new URLSearchParams({ provider: OTHERS[given.with] ?? given.with, redirect_to: redirect, code_challenge: challenge, code_challenge_method: 's256' });
      return Response.json({ url: `${siteOf(env)}/auth/v1/authorize?${to}` });
    }
    if (!email) throw new No('invalid', 'Give the email to send a code to.');
    // The database lets only some emails make an account (sf_guard_signup), and Auth calls that a failure of its own.
    const sent = await auth(env, redirect ? `otp?redirect_to=${encodeURIComponent(redirect)}` : 'otp', { body: { email, create_user: true, ...(redirect && { code_challenge: challenge, code_challenge_method: 's256' }) }, refused: (said) => /Database error saving new user/i.test(said) });
    if (!sent) throw new No('denied', `${email} has no account here and may not make one. Check the address, or ask whoever runs this to let it in: sf setup --provider supabase --email, or an invitation to a team.`);
    return Response.json({});
  }
  if (op === 'login_finish') return Response.json(await finish(env, given));
  if (op === 'login_renew') {
    const s = await auth(env, 'token?grant_type=refresh_token', { body: { refresh_token: words(given.renew_token) } });
    if (!s?.access_token) throw new No('signed_out', 'This sign-in has ended. Run sf login.');
    return Response.json(signIn(s));
  }

  const token = /^Bearer (.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (op === 'pair_claim' && !token) return Response.json(await claim(env, given));
  const lasting = token && (await o.lasting(token));
  if (lasting && !Object.hasOwn(FOR_TOKENS, op)) throw new No('denied', 'A token only reads and saves sessions. Do this on a machine signed in to sf.');
  const authz = lasting ? lasting.auth : token && lasting === undefined ? `Bearer ${token}` : undefined;
  if (!authz) throw new No('signed_out', 'Not signed in. Run sf login.');
  await o.count(authz);

  const end = async (others: boolean) => {
    if (!(await auth(env, `logout?scope=${others ? 'others' : 'local'}`, { authz }))) throw new No('signed_out', 'This sign-in has ended. Run sf login.');
  };
  if (op === 'logout') return await end(Boolean(given.others)), Response.json({});
  if (op === 'live') {
    const known = await database(env, 'ls', '{"ids":[]}', authz, null);
    return known.ok ? Response.json(await live(env, given, authz)) : new Response(await known.text(), { status: known.status, headers: { 'content-type': 'application/json' } });
  }
  if (DOOR.includes(op) || op === 'trust_token') return Response.json(await o.door(op, given, lasting || authz));
  if (lasting) given = FOR_TOKENS[op](given);
  let body = lasting ? JSON.stringify(given) : text;
  let note: string | undefined;
  if (op === 'store_search') {
    // Words in quotes are looked for as they are, and a search without a vector still finds words.
    const meant = env.embed && typeof given.text === 'string' && !given.text.includes('"');
    const vector = meant ? await env.embed!(given.text).catch((err) => void (note = `not searched by meaning (${(err as Error).message})`)) : undefined;
    body = JSON.stringify({ ...given, vector: vector && `[${vector.join(',')}]` });
  }
  // A machine did this before it sent the text; a page can't.
  let redacted: boolean | undefined;
  if (op === 'skills_save' && !given.machine) {
    if (!env.redact) throw new Error('skills_save: no redactor');
    const clean = await env.redact({ description: given.description, body: given.body });
    redacted = clean.body !== given.body;
    body = JSON.stringify({ ...given, ...clean });
  }
  const said = await database(env, op, body, authz, req.headers.get('traceparent'));
  // Marked first, then signed out: if ending the others fails, the same call again does both.
  if (op === 'machines_rm' && said.ok) await end(true);
  if (redacted !== undefined && said.ok) return Response.json({ ...(await said.json()), redacted });
  if (note && said.ok) return Response.json({ ...(await said.json()), note });
  if (lasting && op === 'skills_show' && said.ok) {
    const shown = await said.json();
    if (shown.skill.deleted_at) throw new No('not_found', `No skill "${given.name}".`);
    return Response.json(shown);
  }
  if (lasting && op === 'ls' && said.ok) return Response.json(await unsaid(env, await said.json(), authz));
  if (op.startsWith('files_') && said.ok) return Response.json(await files(env, op, given, await said.json(), authz));
  const headers = new Headers({ 'content-type': 'application/json' });
  const after = said.headers.get('retry-after');
  if (after) headers.set('retry-after', after);
  return new Response(await said.text(), { status: said.status, headers });
}

/** Who a long-lived token is for. */
export interface Lasting { id: string; auth: string }
export interface Way {
  /** The sign-in behind a long-lived token: undefined for what is no such token, null for one that doesn't work. */
  lasting(token: string): Promise<Lasting | null | undefined>;
  /** The agents' door, and the making of tokens, for a long-lived token or the Authorization header of a sign-in. */
  door(op: string, given: Json, who: Lasting | string): Promise<Json>;
  /** Counts this call, and throws tooMany where that is over the project's limit. */
  count(authz: string): Promise<void>;
}
export const tooMany = (message: string, seconds: number) => new No('busy', message, String(seconds));

/** The answer to a request under /sf-api, by the rest of its path; undefined for what is not of this API. */
export async function v1(req: Request, env: Env, path: string, way: Way): Promise<Response | undefined> {
  if (path === DISCOVERY && req.method === 'GET') return Response.json(discovery(env));
  if (!path.startsWith('v1/')) return undefined;
  const said = await run(req, env, path.slice(3), way).catch((err) => {
    if (err instanceof No) return Response.json({ code: err.code, message: err.message }, { status: STATUS[err.code], headers: err.after ? { 'retry-after': err.after } : {} });
    console.error('sf-api/v1', (err as Error).message);
    return Response.json({ message: 'This did not work. Try again.' }, { status: 500 });
  });
  const trace = req.headers.get('traceparent');
  if (trace) said.headers.set('traceparent', trace);
  return said;
}
