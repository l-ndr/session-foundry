// sf-pair: signs a new machine in with a one-time code from `sf trust machine`,
// the web app or the setup, instead of an emailed one.
//
// GET: the project's publishable key, public by design, so that `sf login
// <project-ref>.supabase.co` needs no key in the command (projectAt in
// cli/src/sync/signin.ts).
//
// POST { id, auth } from a machine that has no session yet: the name of the
// code's row and the proof of the code, both made from the whole code with
// scrypt on that machine (cli/src/sync/crypto.ts, pairingSecrets). No part of
// the code comes here, and a code with one character wrong names no row.
// sf_pair_claim spends the code (one use, within 10 minutes). For a
// good one, this makes a magic-link token for the code's owner with Auth's
// admin API, which sends no email, and returns its hash. The machine then
// signs in with it as it would with the link from an email, so the session
// it gets is its own and nothing long-lived passes through here.
// A code from the setup names an email instead of an owner: the same call then makes
// the account, if the project lets that email have one (sf_guard_signup).
// Also returned: the owner's email and, for a code from `sf trust machine`, that
// machine and the content key wrapped for the code (only the code opens it).
//
// Deployed with --no-verify-jwt, since the new machine has no token yet.
// Deploy: npx supabase functions deploy sf-pair --no-verify-jwt --project-ref <project-ref>

declare const Deno: any;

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
const SERVICE = projectKey('SUPABASE_SECRET_KEYS', 'SUPABASE_SERVICE_ROLE_KEY') ?? '';
const headers = { ...asKey(SERVICE), 'content-type': 'application/json' };

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${URL_}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!res.ok) throw new Error(`${path.split('?')[0]}: ${res.status}`);
  return res.json();
}

const refuse = (status: number, error: string) => Response.json({ error }, { status });

Deno.serve(async (req: Request) => {
  if (req.method === 'GET') return Response.json({ anon_key: projectKey('SUPABASE_PUBLISHABLE_KEYS', 'SUPABASE_ANON_KEY') });
  if (req.method !== 'POST') return refuse(405, 'POST only');
  try {
    const body = await req.json().catch(() => ({}));
    const id = typeof body.id === 'string' ? body.id : '';
    const auth = typeof body.auth === 'string' ? body.auth : '';
    if (!/^[0-9a-f]{32}$/.test(id) || !/^[0-9a-f]{64}$/.test(auth)) return refuse(400, 'That is not a one-time code (another version of sf made it; run sf upgrade).');
    const rows = await call('POST', '/rest/v1/rpc/sf_pair_claim', { p_id: id, p_auth: auth });
    const row = rows?.[0];
    // One answer for wrong, used and old codes, so a guess learns nothing.
    if (!row?.owner_id && !row?.email) return refuse(403, 'That code is wrong, used or more than 10 minutes old.');
    const email = row.owner_id ? (await call('GET', `/auth/v1/admin/users/${row.owner_id}`))?.email : row.email;
    if (!email) throw new Error('the owner has no email');
    const link = await call('POST', '/auth/v1/admin/generate_link', { type: 'magiclink', email });
    // GoTrue answers with the token at the top level; supabase-js wraps it in properties.
    const p = link?.properties ?? link;
    if (!p?.hashed_token) throw new Error('no sign-in token');
    return Response.json({
      token_hash: p.hashed_token,
      type: p.verification_type ?? 'magiclink',
      email,
      wrapped_key: row.wrapped_key,
      machine_id: row.machine_id,
    });
  } catch (err) {
    console.error('sf-pair', (err as Error).message);
    return refuse(500, 'Pairing failed on the server. Try again, or sign in by email (sf login --email <your email>).');
  }
});
