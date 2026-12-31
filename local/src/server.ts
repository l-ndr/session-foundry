/**
 * The server of sf local: the sf API (api.ts), its files in a folder, and what the page's buttons do. For agents it
 * runs sf-api itself, the function that answers them on Supabase, which reads the database as it does there: by
 * REST (rest.ts), and a file as Storage gives it. Only programs on this computer reach it, and only with a token
 * it signed: other people with an account here can't read the sessions through it.
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { handle } from '../../setup/supabase/functions/sf-api/index.js';
import type { SignIn } from '../../api/types.js';
import { PACKAGE_ROOT } from '../../cli/src/util.js';
import { Api, type Claims, type Said } from './api.js';
import { USER, type Db } from './db.js';
import type { Machine } from './machine.js';
import { Rest, type Answer } from './rest.js';

/** Where a file is reached with a link from the API. */
const LINKS = '/api/files/';
/** Where sf-api reads one. */
const STORED = '/storage/v1/object/sf-traces/';
const HOUR = 3600;

export interface Local {
  url: string;
  port: number;
  /** What runs the commands queued here, once it is there (machine.ts). */
  machine?: Machine;
  /** Signs a browser in; it works while sf local runs. */
  linkToken: string;
  /** The uploader's sign-in, which is there from the start. */
  session(): SignIn;
  /** A sign-in of the API; each is one of its own, which ends alone. */
  signIn(person?: { id: string; email: string }, seconds?: number): Promise<SignIn>;
  close(): Promise<void>;
}

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** `secret` signs the tokens; with the same one the next time, a browser stays signed in. */
export async function serve(db: Db, o: { files: string; secret: string; port?: number }): Promise<Local> {
  const rest = new Rest(db);
  const serviceKey = `sb_secret_${randomBytes(24).toString('base64url')}`;
  const linkToken = randomBytes(24).toString('base64url');
  const sign = (text: string) => createHmac('sha256', o.secret).update(text).digest('base64url');
  const token = (use: string, seconds: number, person: { id: string; email: string }, signIn: string) => {
    const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ use, sub: person.id, email: person.email, role: 'authenticated', aud: 'authenticated', session_id: signIn, iat: now(), exp: now() + seconds })}`;
    return `${head}.${sign(head)}`;
  };
  const claims = (given: string | undefined, use: string): Claims | undefined => {
    const [head, body, sig, more] = (given ?? '').split('.');
    if (!sig || more !== undefined || !same(sig, sign(`${head}.${body}`))) return undefined;
    const c = JSON.parse(Buffer.from(body, 'base64url').toString());
    return c.use === use && c.exp > now() ? c : undefined;
  };
  const issue = (person: { id: string; email: string }, id: string, seconds = HOUR): SignIn => ({
    access_token: token('access', seconds, person, id), renew_token: token('refresh', 365 * 24 * HOUR, person, id),
    expires: new Date((now() + seconds) * 1000).toISOString(), person: { id: person.id, email: person.email },
  });
  const signIn = async (person = USER, seconds = HOUR) => {
    const id = randomUUID();
    await db.query('insert into auth.sessions (id, user_id) values ($1, $2)', [id, person.id]);
    return issue(person, id, seconds);
  };
  const api = new Api(db, {
    who: (given) => claims(given, 'access'),
    enter: async (ticket) => (same(ticket, linkToken) ? signIn() : undefined),
    async renew(given) {
      const c = claims(given, 'refresh');
      const { rows } = c ? await db.query('select 1 from auth.sessions where id = $1', [c.session_id]) : { rows: [] };
      return c && rows.length ? issue({ id: c.sub, email: c.email }, c.session_id) : undefined;
    },
    end: async (who, others) => void (await db.query(`delete from auth.sessions where user_id = $1 and id ${others ? '<>' : '='} $2`, [who.sub, who.session_id])),
  }, {
    links: (names, put) => Promise.all(names.map(async (name) => {
      const file = fileOf(name);
      if (!file || (put && (await stat(file).catch(() => undefined)))) return undefined;
      const until = String(now() + (put ? HOUR : 60));
      return `${self.url}${LINKS}${name}?token=${until}.${linkSig(`${put ? 'PUT' : 'GET'} ${name}`, until)}`;
    })),
    rm: async (names) => void (await Promise.all(names.map((n) => fileOf(n)).map((f) => f && rm(f, { force: true })))),
  }, String(JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version), (op) => self.machine?.wrote(op === 'commands_send' ? 'sf_commands' : op === 'live_send' ? 'sf_live' : ''),
    (op, raw, token) => agents(`v1/${op}`, 'POST', `Bearer ${token}`, raw), (body) => here(body));
  const session = () => issue(USER, USER.id);

  const no = (message: string, status: number): Answer => ({ status, body: { message, statusCode: String(status) } });

  /** A name in Storage as a file in the folder, or undefined for one sf doesn't write. */
  const fileOf = (name: string): string | undefined => {
    const parts = name.split('/').map(decodeURIComponent);
    return parts.length > 1 && parts.every((p) => /^\w[\w.:-]*$/.test(p)) ? path.join(o.files, ...parts.map(encodeURIComponent)) : undefined;
  };
  const linkSig = (name: string, until: string) => sign(`file ${name} ${until}`);

  /** A link the API gave: it says by itself what it is good for and how long. */
  async function linked(req: IncomingMessage, url: URL, raw: Buffer): Promise<Answer> {
    const name = url.pathname.slice(LINKS.length);
    const file = fileOf(name);
    const [until, sig = ''] = (url.searchParams.get('token') ?? '').split('.');
    if (!file || !same(sig, linkSig(`${req.method} ${name}`, until)) || Number(until) <= now()) return no('That link has expired', 400);
    if (req.method === 'GET') return read(file);
    await put(file, raw);
    return { status: 200, body: {} };
  }
  const put = async (file: string, data: Buffer) => {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, data, { flag: 'wx', mode: 0o600 }).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
    });
  };
  const read = async (file: string): Promise<Answer> => {
    const data = await readFile(file).catch(() => undefined);
    return data ? { status: 200, body: data } : no('Object not found', 404);
  };

  /**
   * Sessions as this computer's terminal knows them: by the agent's own id, since
   * the id in this database means nothing to sf outside it, and with no sf attach, which
   * needs a sign-in there. A status says what its session waits on too, as sf status does: in a
   * project only a machine can read that, and here this is the machine.
   */
  async function here(answer: any): Promise<void> {
    // A tool's result says the same twice, once as text.
    const tool = answer?.result?.structuredContent;
    const found = tool ?? answer;
    const list: Record<string, any>[] = [];
    const walk = (x: any) => {
      if (Array.isArray(x)) x.forEach(walk);
      else if (x && typeof x === 'object') {
        if (typeof x.id === 'string' && 'attach' in x) list.push(x);
        else Object.values(x).forEach(walk);
      }
    };
    walk(found);
    if (!list.length) return;
    const { rows } = await db.query('select id, native_id from public.sf_sessions where id = any ($1::text[])', [list.map((s) => s.id)]);
    const native = new Map(rows.map((r) => [r.id, r.native_id]));
    for (const s of list) Object.assign(s, { attach: null, ref: native.get(s.id), ...(s.state === 'waiting' && { waiting: await self.machine?.waiting(s.id) }) });
    if (tool) answer.result.content = [{ type: 'text', text: JSON.stringify(tool, null, 2) }];
  }

  /** sf-api itself, by what comes after its name. */
  async function agents(route: string, method: string | undefined, authorization = '', body?: string): Promise<Said> {
    const res = await handle(
      new Request(`${self.url}/sf-api/${route}`, { method, headers: { authorization, 'content-type': 'application/json' }, body }),
      { url: self.url, anonKey: '', serviceKey, redact: async (value) => (await import('../../cli/src/sync/redact.js')).redact([value])[0] },
    );
    const out = await res.json().catch(() => undefined);
    await here(out);
    return { status: res.status, body: out };
  }

  async function answer(req: IncomingMessage, url: URL, raw: Buffer): Promise<Answer> {
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    const [, area, , ...parts] = url.pathname.split('/');
    if (url.pathname.startsWith(LINKS)) return linked(req, url, raw);
    const who = claims(bearer, 'access');
    if (url.pathname.startsWith(STORED)) {
      if (!who && req.headers.apikey !== serviceKey) return no('Unauthorized', 401);
      const file = fileOf(url.pathname.slice(STORED.length));
      return file ? read(file) : no('Object not found', 404);
    }
    if (!who) return no('Not signed in', 401);
    if (url.pathname === '/auth/v1/user') return { status: 200, body: { id: who.sub, email: who.email } };
    const body = raw.length ? JSON.parse(raw.toString()) : undefined;
    if (area === 'rest') return rest.handle({ method: req.method ?? 'GET', target: parts.join('/'), query: url.searchParams, body, prefer: String(req.headers.prefer ?? ''), claims: who });
    if (area === 'sf-local') {
      if (req.method !== 'POST' || !self.machine) return no('Not found', 404);
      // A command that fails says why, for the person at the page.
      return self.machine.act(decodeURIComponent(url.pathname.slice('/sf-local/'.length)), body ?? {}).then((out) => ({ status: 200, body: out ?? {} }), (err: Error) => ({ status: 400, body: { error: err.message } }));
    }
    return no('Not found', 404);
  }

  const server: Server = createServer(async (req, res) => {
    let out: Answer;
    try {
      // A web page can point a name of its own at this computer; its requests then carry that name.
      if (req.headers.host !== `127.0.0.1:${self.port}`) out = no('Not found', 404);
      else {
        const url = new URL(req.url ?? '/', self.url);
        const said = await api.answer(self.url, req.method, url.pathname, req.headers, req);
        if (said) out = said;
        else {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(c as Buffer);
          out = await answer(req, url, Buffer.concat(chunks));
        }
      }
    } catch (err) {
      out = no((err as Error).message, 500);
    }
    const bytes = Buffer.isBuffer(out.body);
    res.writeHead(out.status, { 'content-type': bytes ? 'application/octet-stream' : 'application/json', ...out.headers });
    res.end(out.body === undefined ? undefined : bytes ? out.body : JSON.stringify(out.body));
  });
  const self: Local = {
    url: '',
    port: 0,
    linkToken,
    session,
    signIn,
    close: () => new Promise((ok) => {
      server.close(() => ok());
      server.closeAllConnections();
    }),
  };
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(o.port ?? 0, '127.0.0.1', ok);
  });
  self.port = (server.address() as { port: number }).port;
  self.url = `http://127.0.0.1:${self.port}`;
  return self;
}
