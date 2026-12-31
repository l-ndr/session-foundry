import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Provider } from '../../api/test/contract.js';
import type { SignIn } from '../../api/types.js';
import { handle } from '../../setup/supabase/functions/sf-api/index.js';

/**
 * A Supabase project as far as the API goes, for api/test/contract.ts: the real Edge Function (sf-api) and the real
 * database functions (sf_api_ in setup/supabase/schema.sql), with a stand-in for what Supabase puts around them:
 * PostgREST, which takes the status of an answer from the error or from response.status, and Auth. What the
 * stand-in says to a bad token is what PostgREST says. A database is given as two ways to run SQL.
 */
export interface Database {
  /** As its owner. */
  sql(text: string): Promise<unknown>;
  /** One function as a signed-in person: its answer with the status it set, or the error's message and detail. */
  call(fn: string, body: string, claims: Record<string, unknown>, headers: object): Promise<{ out?: string; status?: string; message?: string; detail?: string }>;
}

export async function functionsProvider(db: Database): Promise<Provider> {
  const people = ['first', 'second'].map((name) => ({ id: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@example.test` }));
  for (const p of people) {
    await db.sql(`insert into public.sf_allowed_emails (email) values ('${p.email}'); insert into auth.users (id, email) values ('${p.id}', '${p.email}');`);
  }
  type Known = { person: (typeof people)[number]; session: string; until: number };
  /** An access token outlives its sign-in, as Supabase's do: it is the function in the database that refuses it. */
  const access = new Map<string, Known>();
  const renew = new Map<string, Known>();
  const issue = (person: (typeof people)[number], session: string, seconds = 3600) => {
    const [access_token, refresh_token] = [randomUUID(), randomUUID()];
    const known = { person, session, until: Date.now() + seconds * 1000 };
    access.set(access_token, known);
    renew.set(refresh_token, known);
    return { access_token, refresh_token, expires_at: Math.floor(known.until / 1000), user: person };
  };
  const signIn = async (person: (typeof people)[number], seconds?: number): Promise<SignIn> => {
    const session = randomUUID();
    await db.sql(`insert into auth.sessions (id, user_id) values ('${session}', '${person.id}')`);
    const s = issue(person, session, seconds);
    return { access_token: s.access_token, renew_token: s.refresh_token, expires: new Date(s.expires_at * 1000).toISOString(), person };
  };

  const stored = new Map<string, string>();
  const links = new Map<string, string>();
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const raw = Buffer.concat(parts);
    const say = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const url = new URL(req.url!, address);
    if (url.pathname.startsWith('/functions/v1/')) {
      const asked = new Request(address + req.url!.slice('/functions/v1'.length), { method: req.method, headers: req.headers as Record<string, string>, body: req.method === 'GET' ? undefined : raw });
      const got = await handle(asked, { url: address, anonKey: 'public' });
      return say(got.status, await got.text(), Object.fromEntries(got.headers));
    }
    // Storage: a link signs a path for one use, and the rest is left to its policies, which are not tested here.
    const signed = /^\/storage\/v1\/object\/(upload\/sign|sign)\/sf-traces\/(.+)$/.exec(url.pathname);
    if (url.pathname.startsWith('/storage/')) {
      if (signed && url.searchParams.has('token')) {
        if (url.searchParams.get('token') !== links.get(`${signed[1]} ${signed[2]}`)) return say(400, { statusCode: '403', message: 'signature verification failed' });
        if (req.method === 'PUT') return stored.set(signed[2], raw.toString()), say(200, {});
        return say(200, stored.get(signed[2])!);
      }
      const link = (kind: string, name: string) => (links.set(`${kind} ${name}`, randomUUID()), `/object/${kind}/sf-traces/${name}?token=${links.get(`${kind} ${name}`)}`);
      if (signed) return stored.has(signed[2]) ? say(400, { statusCode: '409', message: 'The resource already exists' }) : say(200, { url: link('upload/sign', signed[2]) });
      const body = JSON.parse(raw.toString());
      if (req.method === 'DELETE') return body.prefixes.forEach((n: string) => stored.delete(n)), say(200, []);
      return say(200, body.paths.map((n: string) => (stored.has(n) ? { signedURL: link('sign', n) } : { signedURL: null, error: 'Either the object does not exist' })));
    }
    if (req.headers.apikey !== 'public') return say(401, { message: 'No API key found in request' });
    const token = req.headers.authorization?.slice('Bearer '.length);
    const who = access.get(token ?? '');
    if (url.pathname === '/auth/v1/token') {
      const s = renew.get(JSON.parse(raw.toString()).refresh_token);
      return s ? say(200, issue(s.person, s.session)) : say(400, { msg: 'Invalid Refresh Token' });
    }
    if (url.pathname === '/auth/v1/logout') {
      if (!who || who.until < Date.now()) return say(403, { msg: 'invalid JWT' });
      const others = url.searchParams.get('scope') === 'others';
      await db.sql(`delete from auth.sessions where user_id = '${who.person.id}' and id ${others ? '<>' : '='} '${who.session}'`);
      for (const [t, s] of renew) if (s.person.id === who.person.id && (s.session === who.session) !== others) renew.delete(t);
      return say(204, '');
    }
    const fn = /^\/rest\/v1\/rpc\/(\w+)$/.exec(url.pathname)?.[1];
    if (!fn) return say(404, { message: 'no such path' });
    if (!token) return say(401, { code: '42501', message: 'permission denied for function sf_session_live' });
    if (!who) return say(401, { code: 'PGRST301', message: 'JWSError' });
    if (who.until < Date.now()) return say(401, { code: 'PGRST303', message: 'JWT expired', details: null, hint: null });
    const trace = req.headers.traceparent;
    const got = await db.call(fn, raw.toString(), { sub: who.person.id, email: who.person.email, session_id: who.session }, trace ? { traceparent: trace } : {});
    const back: Record<string, string> = trace ? { traceparent: String(trace) } : {};
    if (got.out !== undefined) return say(Number(got.status || 200), got.out, back);
    if (!got.detail?.startsWith('{')) return say(got.message?.includes('invalid input syntax for type json') ? 400 : 500, { code: '22P02', message: got.message });
    const detail = JSON.parse(got.detail);
    say(detail.status, { ...JSON.parse(got.message!), details: null, hint: null }, { ...detail.headers, ...back });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    address: `${address}/functions/v1/sf-api`,
    first: await signIn(people[0]), second: await signIn(people[1]), ending: await signIn(people[0]), other: await signIn(people[0]),
    expired: (await signIn(people[0], -10)).access_token,
    close: () => new Promise((ok) => (server.close(() => ok()), server.closeAllConnections())),
  };
}
