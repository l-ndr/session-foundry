import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { API, OPTIONAL, REQUIRED, refusalOf } from '../../../api/groups.js';
import type { ApiError as Refusal, Discovery, FileLink, Operation, Operations, Person, SignIn } from '../../../api/types.js';
import { makeStateDir, PACKAGE_ROOT, sfStateDir, writeJson, writePrivate } from '../util.js';
import { deleteSecret, getSecret, setSecret } from './credstore.js';
import { lightFetch } from './http.js';

/**
 * sf's client for the sf API (api/openapi.json): the one way it reaches the server at the address this machine is
 * signed in to, whoever runs that. cli/native/src/api.rs does the same for the background work, with the same files:
 * where the operations are is kept for a day in provider-answers.json, the sign-in in the credential store.
 */

export type Fetch = typeof fetch;

const DISCOVERY = '/.well-known/session-foundry.json';
const DISCOVERED = 'provider-answers.json';
const DISCOVERED_FOR = 86_400;
const BUSY = 'provider-busy';
/** A person waits for the answer, so fewer than the background work's. */
const TRIES = 3;
/** Longer than this isn't waited for in a command. */
const LONGEST_WAIT_MS = 30_000;
const MAX_WAIT_MS = 300_000;
/** What spends a code or a token that works once; every other operation may be sent again. */
const ONCE = /^(login|pair)_/;

/** The address sf had before it asked for one, in a file of its own: known.json says why. */
const known: { path: string; setup: string } = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'cli/src/sync/known.json'), 'utf8'));

/** Where the sf API is, for a machine signed in to `cfg`; one that signed in before addresses has only the URL from then. */
export function addressOf(cfg: { url: string; address?: string }): string {
  return (process.env.SF_PROVIDER || cfg.address || cfg.url.replace(/\/+$/, '') + known.path).replace(/\/+$/, '');
}

/** A call that did not give what it was asked for. `no_answer`: nobody said no, so asking again could go otherwise. */
export class ApiError extends Error {
  constructor(message: string, readonly code: Refusal['code'] | 'no_answer', readonly status = 0, readonly afterMs?: number) {
    super(message);
  }
}

/** Whether the provider said no, so asking again won't help; false for a dropped connection or a passing failure. */
export const refused = (err: unknown): boolean => err instanceof ApiError && err.code !== 'busy' && err.code !== 'no_answer';

/** What every command says once this machine's sign-in is no longer taken. */
const SIGN_IN_ENDED = "This machine's sign-in has ended. Run sf login.";

/** Whether a call failed for that reason: nothing of other machines can be read until someone signs in here again. */
export const signInEnded = (err: unknown): boolean => err instanceof ApiError && err.message === SIGN_IN_ENDED;

/**
 * Asks until there is an answer, for what goes on for long (sf attach, --follow, --wait): a connection lost for a
 * while doesn't end it. Gives up when the provider says no, at `end`, or once `over` says that nobody waits any more.
 */
export async function untilAnswered<T>(ask: () => Promise<T>, o: { end?: number; over?: () => boolean; down?: (why: string) => void } = {}): Promise<T> {
  const end = o.end ?? Infinity;
  for (let tries = 0; ; tries++) {
    try {
      return await ask();
    } catch (err) {
      if (refused(err) || o.over?.() || Date.now() >= end) throw err;
      if (!tries) o.down?.(`${(err as Error).message}; trying again`);
      await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** Math.min(tries, 3), end - Date.now())));
    }
  }
}

/** `https://host:port` of a URL, if sf may go there: tokens and what sessions said go with it, so https, or plain http to this machine alone. */
export function siteOf(url: string): string {
  if (!URL.canParse(url)) throw new Error(`Not a web address: ${url}`);
  const u = new URL(url);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error(`The provider's address must start with https:// (got ${u.protocol}//${u.host}).`);
  if (u.username || u.password) throw new Error("The provider's address must not contain a user name or password.");
  return u.origin;
}

/** What is kept of the provider's answer about itself, as api.rs keeps it. */
interface Found extends Pick<Discovery, 'base' | 'operations' | 'routes'> { address: string; at: number }

interface Session { access: string; renew: string; expires: number; person?: Person }

const seconds = () => Math.floor(Date.now() / 1000);

/** How long until the next try: longer each time, and never the same for two machines. Tests shorten it. */
const pauseMs = (tries: number) => Number(process.env.SF_RETRY_MS ?? 1000) * 2 ** (tries - 1) * (0.5 + Math.random());

export class Api {
  readonly address: string;
  readonly host: string;
  private site: string;
  private found?: Promise<Found>;
  /** Asked in this run, so asking again would say the same. */
  private fresh = false;
  private session?: Session;
  private renewing?: Promise<string>;
  // A login may be to another provider. Until this machine is registered there
  // it must neither use the sign-in there was nor replace it.
  private pendingLogin = false;

  constructor(cfg: { url: string; address?: string }, private fetchImpl: Fetch = lightFetch) {
    this.address = addressOf(cfg);
    this.site = siteOf(this.address);
    this.host = new URL(this.address).host;
  }

  // ---- what the provider has ----

  private discovery(): Promise<Found> {
    if (!this.found) {
      let saved: Found | undefined;
      try {
        saved = JSON.parse(readFileSync(path.join(sfStateDir(), DISCOVERED), 'utf8'));
      } catch {
        /* not asked yet */
      }
      if (saved?.address === this.address && Math.abs(seconds() - saved.at) < DISCOVERED_FOR) this.found = Promise.resolve(saved);
      else return this.discover();
    }
    return this.found;
  }

  private discover(): Promise<Found> {
    this.found = this.about().then((d) => {
      const keep: Found = { base: d.base, operations: d.operations, routes: d.routes ?? [], address: this.address, at: seconds() };
      makeStateDir();
      writeJson(path.join(sfStateDir(), DISCOVERED), keep);
      this.fresh = true;
      return keep;
    });
    this.found.catch(() => (this.found = undefined));
    return this.found;
  }

  /** What the provider says of itself, asked now. */
  async about(): Promise<Discovery> {
    const { status, body, afterMs } = await this.send('GET', this.address + DISCOVERY, {});
    if (status !== 200 || typeof body?.base !== 'string' || !Array.isArray(body.operations)) {
      // It is there and knows no such address: one from before there was an API.
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) throw this.behind();
      throw this.refusal('discovery', status, body, afterMs);
    }
    if (body.api !== API) throw new ApiError(`${this.host} speaks a newer language than this sf. Run sf upgrade.`, 'unsupported');
    for (const { base } of [body, ...(body.routes ?? [])]) {
      if (!URL.canParse(base) || siteOf(base) !== this.site) {
        throw new ApiError(`${this.host} says its operations are on another site, and sf sends its sign-in nowhere else.`, 'no_answer');
      }
    }
    return body;
  }

  private behind() {
    return new ApiError(`${this.host} is older than this sf: ${this.address.endsWith(known.path) ? `run ${known.setup}` : 'update it'}.`, 'unsupported');
  }

  /** Why an operation isn't there: a group the provider leaves out on purpose, or one it is too old for. */
  private async without(op: Operation) {
    const { operations } = await this.discovery();
    const group = Object.entries(OPTIONAL).find(([, ops]) => (ops as readonly string[]).includes(op));
    const whole = REQUIRED.every((o) => operations.includes(o));
    return group && whole && !group[1].some((o) => operations.includes(o)) ? new ApiError(`${this.host} has no ${group[0]}.`, 'unsupported') : this.behind();
  }

  /** Whether the provider has it: the optional ones it can be without. */
  async has(op: Operation): Promise<boolean> {
    return Boolean(await this.route(op));
  }

  private async route(op: string): Promise<{ base: string; headers?: Record<string, string> } | undefined> {
    const d = await this.discovery();
    return d.routes?.find((r) => r.operations.includes(op)) ?? (d.operations.includes(op) ? d : undefined);
  }

  // ---- calls ----

  /** What an answer that is no success means. Words that aren't the contract's are a gateway's: never shown. */
  private refusal(op: string, status: number, body: unknown, afterMs?: number): ApiError {
    const r = refusalOf(status, body);
    const said = {
      signed_out: SIGN_IN_ENDED,
      denied: `${this.host} does not allow this (${op}).`,
      not_found: `${this.host} has nothing there (${op}).`,
      conflict: `It was changed in the meantime (${op}).`,
      too_large: `That is too much for ${this.host} at once (${op}).`,
      busy: `${this.host} is busy. Try again in a while.`,
    } as Record<string, string>;
    return r ? new ApiError(r.message ?? said[r.code], r.code, status, afterMs) : new ApiError(`${this.host} did not answer (${op}: HTTP ${status}).`, 'no_answer', status, afterMs);
  }

  /** `resend`: asking twice changes no more than asking once, so a connection that was closed just then is no failure (http.ts). */
  private async send(method: string, url: string, headers: Record<string, string>, body?: string, resend = false) {
    const trace = `00-${randomBytes(16).toString('hex')}-${randomBytes(8).toString('hex')}-01`;
    const res = await this.fetchImpl(url, { method, headers: { ...headers, traceparent: trace, ...(body !== undefined && { 'content-type': 'application/json' }) }, body, redirect: 'manual', resend } as RequestInit);
    const after = Number(res.headers?.get('retry-after') || NaN);
    let said: any;
    try {
      said = JSON.parse(await res.text());
    } catch {
      /* no JSON: no answer */
    }
    return { status: res.status, body: said, afterMs: Number.isFinite(after) ? Math.min(after * 1000, MAX_WAIT_MS) : undefined };
  }

  private async ask(op: Operation, body: unknown, token?: string): Promise<any> {
    const to = await this.route(op);
    if (!to) throw await this.without(op);
    const { status, body: said, afterMs } = await this.send('POST', to.base + op, { ...to.headers, ...(token && { authorization: `Bearer ${token}` }) }, JSON.stringify(body), !ONCE.test(op));
    if (status >= 200 && status < 300 && said && typeof said === 'object') return said;
    throw this.refusal(op, status, said, afterMs);
  }

  /** Where the operations are may have changed since they were looked up: once more with what the provider says now. */
  private async lookedUp<T>(ask: () => Promise<T>): Promise<T> {
    try {
      return await ask();
    } catch (err) {
      if (this.fresh || !(err instanceof ApiError) || (err.code !== 'moved' && err.code !== 'unsupported')) throw err;
      await this.discover();
      return ask();
    }
  }

  /** One call, once: for what is asked again soon anyway. */
  async once<K extends Operation>(op: K, body: Operations[K][0]): Promise<Operations[K][1]> {
    let until = 0;
    try {
      until = Number(readFileSync(path.join(sfStateDir(), BUSY), 'utf8')) || 0;
    } catch {
      /* it never asked for long */
    }
    if (until > seconds() && until <= seconds() + MAX_WAIT_MS / 1000) throw new ApiError(`${this.host} is busy and asked sf to wait. Try again in a few minutes.`, 'busy');
    return this.lookedUp(async () => {
      const token = await this.accessToken();
      try {
        return await this.ask(op, body, token);
      } catch (err) {
        if (!(err instanceof ApiError) || err.code !== 'signed_out') throw err;
        // A saved token that no longer works (signed out elsewhere): once more with a new one.
        if (this.session?.access === token) this.session.expires = 0;
        return this.ask(op, body, await this.accessToken(token));
      }
    });
  }

  /** One call, asked again while the provider is busy or fails. A connection that isn't there is said at once (http.ts). */
  call<K extends Operation>(op: K, body: Operations[K][0]): Promise<Operations[K][1]> {
    return this.patiently(() => this.once(op, body));
  }

  private async patiently<T>(ask: () => Promise<T>): Promise<T> {
    for (let tries = 1; ; tries++) {
      try {
        return await ask();
      } catch (err) {
        if (!(err instanceof ApiError) || refused(err)) throw err;
        const pause = Math.max(err.afterMs ?? 0, pauseMs(tries));
        if (pause > LONGEST_WAIT_MS) {
          makeStateDir();
          writePrivate(path.join(sfStateDir(), BUSY), String(seconds() + Math.ceil(pause / 1000)));
        }
        if (tries >= TRIES || pause > LONGEST_WAIT_MS) throw err;
        await new Promise((r) => setTimeout(r, pause));
      }
    }
  }

  /** All there is of a list, part after part, or its first `limit`. */
  async all<K extends keyof Rows>(op: K, body: Operations[K][0], limit = Infinity): Promise<Rows[K][]> {
    const out: Rows[K][] = [];
    for (let next: string | undefined; ; ) {
      const part: any = await this.call(op, { ...body, ...(limit < Infinity && { limit }), ...(next && { next }) });
      out.push(...(part[ROWS[op]] ?? []));
      next = part.next;
      if (!next || out.length >= limit) return out.slice(0, limit);
    }
  }

  // ---- files ----

  /**
   * A session's files, or those of these names, in order, a few at a time. Each link works for a short time and by
   * itself: the sign-in doesn't go with it. A long transcript outlasts them, so what is left is then asked for again.
   */
  async files(session_id: string, what: 'transcript' | 'documents', names: string[], each: (data: Buffer) => void): Promise<void> {
    let links: FileLink[] = [];
    let until = 0;
    let have = 0;
    // Four at once: more would hold too much of a large transcript in memory.
    for (let i = 0; i < names.length; i += 4) {
      const now = names.slice(i, i + 4);
      if (i >= have || Date.now() >= until) {
        const r = await this.call('files_get', { session_id, what, names: names.slice(i, i + 1000) });
        links = r.links;
        have = i + 1000;
        // Before `expires`, which is by another clock than this machine's.
        until = Date.now() + 30_000;
      }
      for (const data of await Promise.all(now.map((n) => this.file(links.find((l) => l.name === n))))) each(data);
    }
  }

  private async file(link?: FileLink): Promise<Buffer> {
    if (!link) throw new ApiError('That file is not in the cloud.', 'not_found', 404);
    siteOf(link.url);
    return this.patiently(async () => {
      const res = await this.fetchImpl(link.url, { method: 'GET', headers: link.headers ?? {}, redirect: 'manual' }).catch((err: Error) => {
        // Dropped halfway through a long transcript: this file again, not all of them.
        throw new ApiError(err.message, 'no_answer');
      });
      if (res.status >= 200 && res.status < 300) return Buffer.from(await res.arrayBuffer());
      await res.text().catch(() => undefined);
      // Whatever answers there is no operation: all that it says is whether the file is to be had.
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) throw new ApiError('That file is not in the cloud.', 'not_found', res.status);
      throw new ApiError(`${this.host} did not answer (a file: HTTP ${res.status}).`, 'no_answer', res.status);
    });
  }

  // ---- the sign-in ----

  /** Takes a sign-in, for this process until saveSession. */
  signedIn(s: SignIn, source: 'login' | 'renewal' = 'login') {
    if (!s?.access_token || !s.renew_token) throw new ApiError('Incomplete sign-in. Run sf login.', 'signed_out', 401);
    if (source === 'login') this.pendingLogin = true;
    this.session = { access: s.access_token, renew: s.renew_token, expires: Math.floor(Date.parse(s.expires) / 1000) || seconds() + 3000, person: s.person };
    if (!this.pendingLogin) this.saveSession();
  }

  /** Commits the sign-in, once the key is there and this machine is registered. */
  saveSession() {
    if (!this.session?.renew) throw new ApiError('Not signed in. Run sf login.', 'signed_out', 401);
    setSecret('refresh-token', this.session.renew);
    // The background work signs in with this while it lasts, instead of spending the one-time token each time.
    // A space between the two, not a tab: macOS's `security -w` prints a value with a control
    // character as hex, so it would never read back and every command would sign in again.
    setSecret('access-token', `${this.session.expires} ${this.session.access}`);
    this.pendingLogin = false;
  }

  /** Forgets the sign-in, here and in the credential store. */
  forget() {
    deleteSecret('refresh-token');
    deleteSecret('access-token');
    this.session = undefined;
  }

  /** `not`: one the provider has just refused. */
  async accessToken(not?: string): Promise<string> {
    if (this.session && this.session.access !== not && this.session.expires - 60 > seconds()) return this.session.access;
    // The one another sf process saved, while it lasts (about an hour), as sf-check does.
    if (!this.pendingLogin) {
      const [expires, access] = (getSecret('access-token') ?? '').split(' ');
      if (access && access !== not && Number(expires) - 60 > seconds()) {
        this.session = { access, renew: '', expires: Number(expires), person: this.session?.person };
        return access;
      }
    }
    // Calls made at the same time share one renewal, since the token works once.
    this.renewing ??= this.renew().finally(() => (this.renewing = undefined));
    return this.renewing;
  }

  private async renew(): Promise<string> {
    // The stored token first: each one works once, and another sf process may have used ours since.
    const renew_token = (this.pendingLogin ? undefined : getSecret('refresh-token')) ?? this.session?.renew;
    if (!renew_token) throw new ApiError('Not signed in. Run sf login.', 'signed_out', 401);
    const s: SignIn = await this.lookedUp(() => this.ask('login_renew', { renew_token })).catch((err) => {
      throw err instanceof ApiError && err.code === 'signed_out' ? new ApiError(SIGN_IN_ENDED, 'signed_out', 401) : err;
    });
    this.signedIn(s, 'renewal');
    return s.access_token;
  }

  /** Who is signed in, where this process has been told. */
  get person(): Person | undefined {
    return this.session?.person;
  }
}

const ROWS = { ls: 'sessions', machines: 'machines', files: 'files', store_read: 'rows', replies: 'events' } as const;
type Rows = {
  ls: Operations['ls'][1]['sessions'][number];
  machines: Operations['machines'][1]['machines'][number];
  files: Operations['files'][1]['files'][number];
  store_read: Operations['store_read'][1]['rows'][number];
  replies: Operations['replies'][1]['events'][number];
};
