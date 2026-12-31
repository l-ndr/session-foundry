import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { API, REQUIRED, STATUS } from '../../api/groups.js';
import type { Provider } from '../../api/test/contract.js';
import type { SignIn } from '../../api/types.js';

/**
 * The database functions of the API (sf_api_ in setup/supabase/schema.sql) as a provider for api/test/contract.ts,
 * with the little around them that Supabase does: PostgREST, which takes the status of an answer from the error, and
 * Auth. A database is given as two ways to run SQL.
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
  const signIns = new Map<string, { person: (typeof people)[number]; session: string }>();
  const issue = (person: (typeof people)[number], session: string): SignIn => {
    const [access_token, renew_token] = [randomUUID(), randomUUID()];
    for (const t of [access_token, renew_token]) signIns.set(t, { person, session });
    return { access_token, renew_token, expires: new Date(Date.now() + 3600_000).toISOString(), person };
  };
  const signIn = async (person: (typeof people)[number]) => {
    const session = randomUUID();
    await db.sql(`insert into auth.sessions (id, user_id) values ('${session}', '${person.id}')`);
    return issue(person, session);
  };
  const end = async (person: string, session: string, others: boolean) => {
    await db.sql(`delete from auth.sessions where user_id = '${person}' and id ${others ? '<>' : '='} '${session}'`);
    for (const [t, s] of signIns) if (s.person.id === person && (s.session === session) !== others && t) signIns.delete(t);
  };

  const server = createServer(async (req, res) => {
    const trace = req.headers.traceparent;
    const say = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', ...(trace && { traceparent: String(trace) }) });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const no = (code: keyof typeof STATUS, message: string) => say(STATUS[code], { code, message });
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const raw = Buffer.concat(parts).toString();
    if (req.method === 'GET') return say(200, { api: API, provider: 'functions', package: 'session-foundry-functions', version: '0.0.0', base: `${address}/api`, operations: REQUIRED });
    const op = req.url!.slice('/api/'.length);
    if (!(REQUIRED as readonly string[]).includes(op)) return no('unsupported', `There is no ${op}.`);
    let body: any;
    try {
      body = JSON.parse(raw);
    } catch {
      return no('invalid', 'The request is not JSON.');
    }
    if (op === 'login_renew') {
      const s = signIns.get(body.renew_token);
      return s ? say(200, issue(s.person, s.session)) : no('signed_out', 'This sign-in has ended.');
    }
    // An access token outlives its sign-in, as Supabase's do, so it is the function that refuses it.
    const who = known.get(req.headers.authorization?.slice('Bearer '.length) ?? '') ?? signIns.get(req.headers.authorization?.slice('Bearer '.length) ?? '');
    if (!who) return no('signed_out', 'Not signed in.');
    known.set(req.headers.authorization!.slice('Bearer '.length), who);
    if (op === 'logout') return end(who.person.id, who.session, Boolean(body.others)).then(() => say(200, {}));
    const got = await db.call(`sf_api_${op}`, raw, { sub: who.person.id, email: who.person.email, session_id: who.session }, trace ? { traceparent: trace } : {});
    if (got.out === undefined) {
      const detail = got.detail?.startsWith('{') ? JSON.parse(got.detail) : undefined;
      return detail ? say(detail.status, got.message) : say(500, { message: got.message });
    }
    if (op === 'machines_rm') await end(who.person.id, who.session, true);
    say(Number(got.status || 200), got.out);
  });
  const known = new Map<string, { person: (typeof people)[number]; session: string }>();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    address,
    first: await signIn(people[0]), second: await signIn(people[1]), ending: await signIn(people[0]), other: await signIn(people[0]),
    close: () => new Promise((ok) => (server.close(() => ok()), server.closeAllConnections())),
  };
}
