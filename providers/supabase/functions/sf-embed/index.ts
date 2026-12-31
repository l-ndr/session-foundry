// sf-embed: vectors for sf search, from Supabase's built-in gte-small model,
// so no machine runs a model and nothing leaves Supabase.
//
// POST { query: string } with a user's access token returns { embedding } for
// it (384 numbers), for a search.
//
// POST { auto: share, of: shares } with the x-sf-embed-secret header: the database's own
// once-a-minute job (providers/supabase/auto-embed.sql) asking it to embed waiting
// messages of one share out of so many, long ones in parts ("p"). It uses the service role,
// through two functions that check the secret first.
//
// Where the project limits each person's calls to sf-api (SF_CALLS_PER_MINUTE, in
// the functions' secrets), a user's call here counts as one of them: it runs a
// model, which costs more than most of those.
//
// Deployed with --no-verify-jwt, since the database has no user token to
// send; a user's token is checked here instead, before any work.
// Deploy: supabase functions deploy sf-embed --no-verify-jwt (docs/how-it-works.md).

declare const Supabase: any;
declare const Deno: any;

const model = new Supabase.ai.Session('gte-small');
// gte-small reads 512 tokens at most, and its cost grows faster than the
// text; the start of a message says what it is about.
const MAX_CHARS = 1200;
const BATCH = 10;
// A worker gets 2 s of CPU (Supabase, Edge Functions limits) and is stopped past it, with all it
// had not stored yet. Embedding is nearly all CPU, and a worker may be given several of the
// minute's calls at once. So those take turns, and together start no new text after this much time
// spent embedding: the calls that find it spent ask the database for nothing, and the next minute's
// take the rest.
const BUDGET_MS = 700;
const TOGETHER_MS = 30_000;
let spent = 0;
let since = 0;
let turn: Promise<unknown> = Promise.resolve();

async function embed(text: string): Promise<number[]> {
  const t = performance.now();
  try {
    return Array.from(await model.run(text.slice(0, MAX_CHARS), { mean_pool: true, normalize: true }) as number[]);
  } finally {
    spent += performance.now() - t;
  }
}

/**
 * A key Supabase gives every function: a named set (JSON) in projects with the
 * new API keys, one legacy key in the others.
 */
const projectKey = (set: string, legacy: string): string | undefined => {
  const keys = JSON.parse(Deno.env.get(set) || '{}');
  return keys.default ?? Object.values(keys)[0] ?? Deno.env.get(legacy);
};
/** The headers that act as a key. Only a legacy key is a JWT; Supabase refuses a new one as a Bearer token. */
const asKey = (key: string): Record<string, string> => (key.startsWith('eyJ') ? { apikey: key, authorization: `Bearer ${key}` } : { apikey: key });

const URL_ = Deno.env.get('SUPABASE_URL');
const ANON = projectKey('SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY') ?? '';
const SERVICE = projectKey('SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY') ?? '';
const PER_MINUTE = Number(Deno.env.get('SF_CALLS_PER_MINUTE')) || undefined;

/**
 * This call counted with the caller's calls to sf-api (sf_count_call), and how many that
 * makes this minute. If counting fails, the call goes on, as there.
 */
async function callsThisMinute(auth: string): Promise<number> {
  try {
    const res = await fetch(`${URL_}/rest/v1/rpc/sf_count_call`, { method: 'POST', headers: { apikey: ANON, authorization: auth, 'content-type': 'application/json' }, body: '{}' });
    if (!res.ok) throw new Error(String(res.status));
    return Number(await res.json());
  } catch (err) {
    console.error(`Could not count a call: ${(err as Error).message}`);
    return 0;
  }
}

/** A database function, as the service role. */
async function rpc(fn: string, args: unknown) {
  const res = await fetch(`${URL_}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { ...asKey(SERVICE), 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (!res.ok) throw new Error(`${fn}: ${await res.text()}`);
  return res.json();
}

/** Embeds what `list` returns and stores it with `store`. */
async function fill(list: () => Promise<{ session_id: string; seq: number; text: string; part: number; revision: string }[]>, store: (items: unknown[]) => Promise<number>) {
  if (performance.now() - since > TOGETHER_MS) [spent, since] = [0, performance.now()];
  if (spent > BUDGET_MS) return { embedded: 0 };
  const items = [];
  for (const r of await list()) {
    if (spent > BUDGET_MS) break;
    items.push({ s: r.session_id, q: r.seq, p: r.part, revision: r.revision, e: await embed(r.text ?? '') });
  }
  return { embedded: items.length ? await store(items) : 0 };
}

Deno.serve(async (req: Request) => {
  try {
    const body = await req.json().catch(() => ({}));
    const secret = req.headers.get('x-sf-embed-secret');
    if (secret) {
      const [share, shares] = [Number(body.auto) || 0, Number(body.of) || 1];
      const mine = turn.then(() => fill(
        () => rpc('sf_auto_unembedded', { secret, share, shares, n: BATCH }),
        (items) => rpc('sf_auto_set_embeddings', { secret, items }),
      ));
      turn = mine.catch(() => {}); // one that failed is no reason to keep the next from its turn
      return Response.json(await mine);
    }
    // A user: only a valid sign-in gets any work done.
    const auth = req.headers.get('Authorization') ?? '';
    const who = await fetch(`${URL_}/auth/v1/user`, { headers: { apikey: ANON, authorization: auth } });
    if (!who.ok) return Response.json({ error: 'sign in first' }, { status: 401 });
    if (PER_MINUTE && (await callsThisMinute(auth)) > PER_MINUTE) {
      const wait = 60 - new Date().getUTCSeconds();
      return Response.json({ error: `Too many calls: ${PER_MINUTE} a minute is the most here. Try again in ${wait} seconds.` }, { status: 429, headers: { 'retry-after': String(wait) } });
    }
    if (typeof body.query !== 'string' || !body.query.trim()) return Response.json({ error: 'query is missing' }, { status: 400 });
    return Response.json({ embedding: await embed(body.query) });
  } catch (err) {
    return Response.json({ error: (err as Error).message }, { status: 500 });
  }
});
