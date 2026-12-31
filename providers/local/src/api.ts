/**
 * The sf API (api/openapi.json) as the local provider answers it: each operation is the database function of that
 * name (sf_api_<operation> in providers/supabase/schema.sql), run as the person who asks, under the schema's own
 * rules. Only signing in is done here: with the link that it shows in the terminal, since there is nobody to send a code to.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { API, MAX_REQUEST, OPEN, OPTIONAL, REQUIRED, STATUS } from '../../../api/groups.js';
import type { ApiError, Discovery, FileLinks, LoginFinishIn, LoginRenewIn, LogoutIn, Operation, SignIn } from '../../../api/types.js';
import type { Db } from './db.js';

export const DISCOVERY = '/.well-known/session-foundry.json';
const BASE = '/api/v1/';
const OPERATIONS: readonly Operation[] = [...REQUIRED, ...OPTIONAL.files, ...OPTIONAL['pages for the web app'], ...OPTIONAL['tools for agents']];
const AGENTS: readonly Operation[] = OPTIONAL['tools for agents'];

/** What an access token says, as auth.jwt() reads it in the database. */
export interface Claims { sub: string; session_id: string; email: string; [k: string]: unknown }
export interface SignIns {
  /** Who an access token is for, if this one signed it and it hasn't run out. Whether its sign-in was ended is the database's to say. */
  who(token: string | undefined): Claims | undefined;
  /** A new sign-in, with the ticket of the link. */
  enter(ticket: string): Promise<SignIn | undefined>;
  renew(token: string): Promise<SignIn | undefined>;
  end(who: Claims, others: boolean): Promise<void>;
}
/** The files themselves. A name is the path to it in the folder: <person>/<session>/<file>, or .../files/<file> for a document. */
export interface Files {
  /** Links that work by themselves for a while, to read files or, those that aren't there yet, to put them. */
  links(names: string[], put: boolean): Promise<(string | undefined)[]>;
  rm(names: string[]): Promise<void>;
}
export interface Said { status: number; body: unknown; headers?: Record<string, string> }

const no = (code: ApiError['code'], message: string): Said => ({ status: STATUS[code], body: { code, message } });

export class Api {
  /** `changed`: something was written that this computer acts on, by the operation that wrote it. */
  constructor(private db: Db, private signIns: SignIns, private files: Files, private version: string, private changed: (op: Operation) => void,
    /** What agents ask, which is sf-api's to answer: the same function that runs on Supabase. */
    private agents: (op: Operation, raw: string, token: string) => Promise<Said>,
    /** Adds what only this computer knows of the sessions on a page. */
    private here: (body: unknown) => Promise<void>) {}

  /** The answer to a request, or undefined for one that is for something else here. */
  async answer(url: string, method: string | undefined, path: string, headers: IncomingHttpHeaders, body: AsyncIterable<Buffer>): Promise<Said | undefined> {
    if (path === DISCOVERY) {
      const found: Discovery = { api: API, provider: 'local', package: 'session-foundry-provider-local', version: this.version, base: url + BASE, operations: [...OPERATIONS] };
      return { status: 200, body: found };
    }
    if (!path.startsWith(BASE)) return undefined;
    const trace = headers.traceparent;
    const said = await this.run(method, path.slice(BASE.length), headers, body);
    return { ...said, headers: { ...said.headers, ...(typeof trace === 'string' && { traceparent: trace }) } };
  }

  private async run(method: string | undefined, name: string, headers: IncomingHttpHeaders, body: AsyncIterable<Buffer>): Promise<Said> {
    const op = OPERATIONS.find((r) => r === name);
    if (method !== 'POST' || !op) return no('unsupported', `The local provider has no ${name}.`);
    const token = /^Bearer (.+)$/i.exec(headers.authorization ?? '')?.[1];
    const who = this.signIns.who(token);
    if (!who && !OPEN.includes(op)) return no('signed_out', 'Not signed in. Open the link that it shows in the terminal.');
    const parts: Buffer[] = [];
    let size = 0;
    // Read to its end though it is too much: the one who sends it reads no answer before that.
    for await (const part of body) if ((size += part.length) <= MAX_REQUEST) parts.push(part);
    if (size > MAX_REQUEST) return no('too_large', 'The request is over 2 MB. Send it in parts.');
    const raw = Buffer.concat(parts).toString();
    let given: any;
    try {
      given = JSON.parse(raw);
    } catch {
      return no('invalid', 'The request is not JSON.');
    }
    if (!given || typeof given !== 'object') return no('invalid', 'The request is not a JSON object.');
    switch (op) {
      case 'login_start':
        return no('denied', 'The local provider sends no codes. Open the link that it shows.');
      case 'login_finish': {
        const { ticket } = given as LoginFinishIn;
        const got = typeof ticket === 'string' ? await this.signIns.enter(ticket) : undefined;
        return got ? { status: 200, body: got } : no('denied', 'That link is from an earlier start. Open the one that it shows now.');
      }
      case 'login_renew': {
        const got = await this.signIns.renew(String((given as LoginRenewIn).renew_token));
        return got ? { status: 200, body: got } : no('signed_out', 'This sign-in has ended. Open the link that it shows in the terminal.');
      }
      case 'logout':
        await this.signIns.end(who!, Boolean((given as LogoutIn).others));
        return { status: 200, body: {} };
    }
    if (AGENTS.includes(op)) {
      // Whether the sign-in was ended is the database's to say.
      const known = await this.call('ls', '{"ids":[]}', who!);
      return known.status === 200 ? this.agents(op, raw, token!) : known;
    }
    const said = await this.call(op, raw, who!);
    if (said.status === 200) {
      if (op === 'machines_rm') await this.signIns.end(who!, true);
      this.changed(op);
      if (op.startsWith('app_')) await this.here(said.body);
      if (op.startsWith('files_')) said.body = await this.fileLinks(op, given, said.body);
    }
    return said;
  }

  /** The database has said whose folder it is, and which names the caller may have there. */
  private async fileLinks(op: Operation, given: any, may: any): Promise<FileLinks | { kept: string[] }> {
    const at = (name: string) => `${may.owner}/${given.session_id}/${given.what === 'documents' ? 'files/' : ''}${name}`;
    if (op === 'files_rm') {
      await this.files.rm(given.names.filter((n: string) => !may.kept.includes(n)).map(at));
      return { kept: may.kept };
    }
    const urls = await this.files.links(may.names.map(at), op === 'files_put');
    return { links: may.names.flatMap((name: string, i: number) => (urls[i] ? [{ name, url: urls[i] }] : [])) };
  }

  /** As PostgREST calls it: a function refuses with an error that carries the answer, or sets the status itself. */
  private async call(op: Operation, body: string, who: Claims): Promise<Said> {
    try {
      return await this.db.transaction(async (tx) => {
        await tx.query(`select set_config('request.jwt.claims', $1, true)`, [JSON.stringify(who)]);
        await tx.exec('set local role authenticated');
        const { rows: [{ out }] } = await tx.query<{ out: unknown }>(`select public.sf_api_${op}($1::jsonb) as out`, [body]);
        const { rows: [{ status }] } = await tx.query<{ status: string | null }>(`select current_setting('response.status', true) as status`);
        return { status: Number(status || 200), body: out };
      });
    } catch (err) {
      const e = err as { code?: string; message: string; detail?: string };
      if (e.code !== 'PGRST') return { status: 500, body: { message: e.message } };
      const { status, headers } = JSON.parse(e.detail!);
      return { status, headers, body: JSON.parse(e.message) };
    }
  }
}
