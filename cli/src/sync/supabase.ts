import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeStateDir, sfStateDir, writeJson } from '../util.js';
import { deleteSecret, getSecret, setSecret } from './credstore.js';
import { lightFetch } from './http.js';

/**
 * A small Supabase client over https (lightFetch, with a time limit): Auth (email code), PostgREST, RPC
 * and Storage. No SDK, so sf has no runtime dependencies.
 */

// The identity and availability fields shared by machine queries.
export interface MachineRow {
  id: string;
  name: string;
  last_seen: string;
  revoked_at: string | null;
}

export interface ProjectConfig {
  url: string;
  /** The project's public (anon / publishable) key. Safe to keep in a file; RLS guards the data. */
  anonKey: string;
  /** The website this machine joined through (sf login <website>), as sf login takes it. */
  site?: string;
  email?: string;
  machineId?: string;
  machineName?: string;
  /** When this machine first signed in to the project. */
  loginAt?: string;
  upload?: UploadSettings;
}

/** What uploads include besides the console view: sf sync set and sf sync allow. */
export interface UploadSettings {
  /** Sessions whose whole transcript goes up whatever the rest says, by transcript path (sf sync allow). */
  allow?: string[];
  /**
   * 'all' (transcripts on) keeps every whole transcript uploaded too; without it
   * only what the agent's console shows goes up.
   */
  transcripts?: 'all';
  /** Documents sessions write (sf files): uploaded unless 'off' (files off). */
  files?: 'off';
}

function configFile() {
  return path.join(sfStateDir(), 'supabase.json');
}

export function loadProject(): ProjectConfig | undefined {
  const url = process.env.SF_SUPABASE_URL;
  const anonKey = process.env.SF_SUPABASE_ANON_KEY;
  let saved: Partial<ProjectConfig> = {};
  try {
    saved = JSON.parse(readFileSync(configFile(), 'utf8'));
  } catch {
    /* not set up */
  }
  const merged = { ...saved, ...(url ? { url } : {}), ...(anonKey ? { anonKey } : {}) };
  return merged.url && merged.anonKey ? (merged as ProjectConfig) : undefined;
}

export function saveProject(cfg: ProjectConfig) {
  makeStateDir();
  writeJson(configFile(), cfg, true);
}

/**
 * Tokens, keys and ciphertext go to this address, so it must be https. Plain
 * http is allowed only to this machine, for tests and a local Supabase.
 * SF_SUPABASE_URL can bypass the check at sf login, so it is made here.
 */
export function secureUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Not a valid Supabase URL: ${url}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new Error(`The Supabase URL must start with https:// (got ${u.protocol}//${u.host}).`);
  if (u.username || u.password) throw new Error('The Supabase URL must not contain a user name or password.');
  return url;
}

/** What sf-pair answers for a good pairing code. */
export interface PairClaim {
  token_hash: string;
  type: string;
  email: string;
  /** With a code from sf trust machine; one from the web app or sf-setup brings no key. */
  wrapped_key: string | null;
  machine_id: string | null;
}

export class SupabaseError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

/** Whether Supabase said no, so asking again won't help; false for a dropped connection or a passing failure. */
export const refused = (err: unknown): boolean =>
  err instanceof SupabaseError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429;

/** What every command says once Supabase no longer takes this machine's sign-in. */
const SIGN_IN_ENDED = "This machine's sign-in has ended. Run sf login.";

/** Whether a request failed for that reason: no cloud read will work until someone signs in here again. */
export const signInEnded = (err: unknown): boolean => err instanceof SupabaseError && err.message === SIGN_IN_ENDED;

/**
 * Asks until Supabase answers, for what goes on for long (sf attach, --follow,
 * --wait): a connection lost for a while doesn't end it. Gives up when Supabase
 * says no, at `end`, or once `over` says that nobody waits any more.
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

interface AuthSession {
  access_token: string;
  refresh_token: string;
  expires_at?: number;
  user?: { id: string; email?: string };
}

export type Fetch = typeof fetch;

/** The user an access token is for, from its own payload (it is ours, so no need to check it here). */
function tokenUser(token: string): AuthSession['user'] {
  try {
    const sub = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')).sub;
    return typeof sub === 'string' ? { id: sub } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A table, column, database function or Edge Function this sf uses is missing:
 * the project was set up by an older sf. Every caller gets the one message that
 * says so, instead of each feature checking for its own.
 */
function isBehind(pathname: string, status: number, code: unknown, msg: string): boolean {
  if (/^(PGRST20[245]|42P01|42703|42883)$/.test(String(code ?? ''))) return true;
  return status === 404 && pathname.startsWith('/functions/v1/') && /function (was )?not found/i.test(msg);
}

/**
 * The oldest setup of the project this sf works with (SETUP_VERSION in setup/src/provision.ts),
 * or, when newer, the one with the latest security fix in the database: people are told to run
 * sf-setup for either.
 */
export const NEEDS_SETUP = 21;

/** What add-ons need: the setup that keeps their sessions out of every team (engine.rs checks it too, before each upload of one). */
export const NEEDS_SETUP_ADDONS = 22;

/** Whether the project was set up by an sf older than this one needs. */
export async function projectBehind(sb: Supabase, needs = NEEDS_SETUP): Promise<boolean> {
  try {
    const have = await sb.rpc<string>('sf_setup_version', {});
    return !(Number(have) >= needs);
  } catch (err) {
    if ((err as SupabaseError).status === 404) return true;
    throw err;
  }
}

export class Supabase {
  private session?: AuthSession;
  private refreshing?: Promise<string>;
  /** Whether the session in use is the saved access token, which may have been signed out. */
  private cached = false;
  private triedCache = false;
  // A login may be for a different project. Until registration succeeds it
  // must neither use the previous project's credentials nor replace them.
  private pendingLogin = false;

  constructor(
    public cfg: ProjectConfig,
    private fetchImpl: Fetch = lightFetch,
  ) {
    secureUrl(cfg.url);
  }

  private async call(method: string, pathname: string, opts: {
    body?: unknown; headers?: Record<string, string>; auth?: boolean; onCount?: (total: number) => void;
  } = {}): Promise<any> {
    const headers: Record<string, string> = { apikey: this.cfg.anonKey, 'content-type': 'application/json', ...opts.headers };
    if (opts.onCount) headers.prefer = 'count=exact';
    if (opts.auth !== false) headers.authorization = `Bearer ${await this.accessToken()}`;
    const cached = opts.auth !== false && this.cached ? this.session : undefined;
    const res = await this.fetchImpl(this.cfg.url.replace(/\/$/, '') + pathname, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    // A saved access token that no longer works (signed out elsewhere): get a new one, once.
    if (res.status === 401 && cached) {
      await res.text().catch(() => undefined);
      this.discardCached(cached);
      return this.call(method, pathname, opts);
    }
    const text = await res.text();
    let json: any = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const msg = json?.msg || json?.message || json?.error_description || json?.error || text || res.statusText;
      if (isBehind(pathname, res.status, json?.code, msg)) throw new SupabaseError(`Your Supabase project is older than this sf (${msg}): run sf-setup.`, res.status);
      throw new SupabaseError(`Supabase ${method} ${pathname.split('?')[0]}: ${msg}`, res.status);
    }
    if (opts.onCount) {
      const count = /\/(\d+)$/.exec(res.headers?.get('content-range') ?? '');
      if (count) opts.onCount(Number(count[1]));
    }
    return json;
  }

  // ---- Auth ----

  /** Sends a sign-in email (a 10-digit code, or a link on default templates). An email the project allows gets an account with it. */
  async sendCode(email: string) {
    await this.call('POST', '/auth/v1/otp', { auth: false, body: { email, create_user: true } });
  }

  async verifyCode(email: string, token: string) {
    const s: AuthSession = await this.call('POST', '/auth/v1/verify', { auth: false, body: { email, token, type: 'email' } });
    this.setSession(s, 'login');
    return s.user;
  }

  /**
   * Signs in with the link from the sign-in email. Supabase's default emails on
   * the free tier carry only a link (editing templates needs a paid plan or
   * custom SMTP). The link holds a one-time token hash, which is verified here
   * without opening it. A link that was already opened redirects to an address
   * whose fragment holds the session itself, so that works too.
   */
  async verifyLink(link: string) {
    const u = new URL(link.trim());
    const frag = new URLSearchParams(u.hash.replace(/^#/, ''));
    if (frag.get('error_description')) throw new SupabaseError(`Supabase sign-in: ${frag.get('error_description')}`, 401);
    const access = frag.get('access_token');
    const refresh = frag.get('refresh_token');
    if (access && refresh) {
      const expiresIn = Number(frag.get('expires_in') ?? 3600);
      this.setSession({ access_token: access, refresh_token: refresh, expires_at: Math.floor(Date.now() / 1000) + expiresIn }, 'login');
      return undefined;
    }
    const tokenHash = u.searchParams.get('token_hash') ?? u.searchParams.get('token');
    if (!tokenHash) throw new Error("That link doesn't look like a Supabase sign-in link.");
    return this.verifyTokenHash(tokenHash, u.searchParams.get('type') ?? 'email');
  }

  /** Signs in with a one-time token's hash, from an emailed link or from sf-pair. */
  async verifyTokenHash(tokenHash: string, type: string) {
    const s: AuthSession = await this.call('POST', '/auth/v1/verify', { auth: false, body: { token_hash: tokenHash, type } });
    this.setSession(s, 'login');
    return s.user;
  }

  /**
   * Files a one-time code, by the values made from it, and says until when it is good: 10 minutes. For a browser or
   * an app, `browser` is its new id and `browserSig` this machine's word for it.
   */
  pairCreate(p: { id: string; auth: string; wrappedKey: string; machine: string; browser?: string; browserSig?: string }): Promise<string> {
    // Every argument by name, so a project whose function takes fewer says that it is older (isBehind).
    return this.rpc<string>('sf_pair_create', {
      p_id: p.id,
      p_auth_hash: createHash('sha256').update(p.auth).digest('hex'),
      p_wrapped_key: p.wrappedKey,
      p_machine: p.machine,
      p_browser: p.browser ?? null,
      p_browser_sig: p.browserSig ?? null,
    });
  }

  /**
   * Spends a pairing code with the sf-pair Edge Function, before this machine
   * has a session, so without a token.
   */
  pairClaim(id: string, auth: string): Promise<PairClaim> {
    return this.call('POST', '/functions/v1/sf-pair', { auth: false, body: { id, auth } });
  }

  // Another request may already have refreshed this token while we waited.
  private discardCached(rejected: AuthSession) {
    if (this.session === rejected) {
      this.session = undefined;
      this.cached = false;
    }
  }

  private setSession(s: AuthSession, source: 'login' | 'refresh') {
    if (!s?.refresh_token || !s.access_token) throw new SupabaseError('Incomplete sign-in. Run sf login.', 401);
    if (source === 'login') this.pendingLogin = true;
    this.cached = false;
    this.session = { ...s, expires_at: s.expires_at ?? Math.floor(Date.now() / 1000) + 3000 };
    if (!this.pendingLogin) this.saveSession();
  }

  /** Commit the sign-in after unlocking the key and registering this machine. */
  saveSession() {
    if (!this.session?.refresh_token) throw new SupabaseError('Not signed in. Run sf login.', 401);
    setSecret('refresh-token', this.session.refresh_token);
    // The background work signs in with this while it lasts, instead of spending
    // the one-time refresh token each time (cli/native/src/supabase.rs).
    // A space between the two, not a tab: macOS's `security -w` prints a value with a control
    // character as hex, so it would never read back and every command would sign in again.
    setSecret('access-token', `${this.session.expires_at} ${this.session.access_token}`);
    this.pendingLogin = false;
  }

  async accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.session && (this.session.expires_at ?? 0) - 60 > now) return this.session.access_token;
    // The access token another sf process saved, while it lasts (about an hour), as sf-check
    // does: a refresh per command would spend the one-time refresh token every time.
    if (!this.session && !this.triedCache) {
      this.triedCache = true;
      const [exp, token] = (getSecret('access-token') ?? '').split(' ');
      if (token && Number(exp) - 60 > now) {
        this.session = { access_token: token, refresh_token: '', expires_at: Number(exp), user: tokenUser(token) };
        this.cached = true;
        return token;
      }
    }
    // Calls made at the same time share one refresh, since the token works once.
    this.refreshing ??= this.refresh().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    // The stored token first: each one works once, and another sf process may have used ours since.
    const refresh = this.pendingLogin ? this.session?.refresh_token : getSecret('refresh-token') ?? this.session?.refresh_token;
    if (!refresh) throw new SupabaseError('Not signed in. Run sf login.', 401);
    const s: AuthSession = await this.call('POST', '/auth/v1/token?grant_type=refresh_token', { auth: false, body: { refresh_token: refresh } }).catch((err) => {
      // Auth answers 400 for a token it no longer takes: signed out from another machine (sf machines
      // revoke), expired, or its user gone. Its own words for that ("Invalid Refresh Token") tell nobody what to do.
      throw (err as SupabaseError).status === 400 ? new SupabaseError(SIGN_IN_ENDED, 401) : err;
    });
    this.setSession(s, 'refresh');
    return s.access_token;
  }

  async userId(): Promise<string> {
    if (this.session?.user?.id) return this.session.user.id;
    const u = await this.call('GET', '/auth/v1/user');
    return u.id;
  }

  async signOut() {
    try {
      await this.call('POST', '/auth/v1/logout?scope=local');
    } finally {
      deleteSecret('refresh-token');
      deleteSecret('access-token');
      this.session = undefined;
    }
  }

  /** Ends every other sign-in of this user, keeping this one: the other machines, every API token (sf trust) and the web app. */
  async signOutOthers() {
    await this.call('POST', '/auth/v1/logout?scope=others');
  }

  // ---- Data ----

  select<T = any>(table: string, query: string): Promise<T[]> {
    return this.call('GET', `/rest/v1/${table}?${query}`);
  }

  /** Read in a stable order, up to limit rows. A project may cap each page below 1000. */
  selectAll<T>(table: string, query: string, options?: { page?: number; limit?: number }): Promise<T[]> {
    return this.readPages<T>(`/rest/v1/${table}?${query}`, undefined, options);
  }

  /** Only read-only functions can be repeated for subsequent pages. */
  rpcRows<T>(fn: 'sf_recent_live' | 'sf_hybrid_search', args: object, order: string, limit: number): Promise<T[]> {
    return this.readPages<T>(`/rest/v1/rpc/${fn}?order=${order}`, args, { limit });
  }

  private async readPages<T>(path: string, body: object | undefined, { page = 1000, limit = Infinity } = {}): Promise<T[]> {
    const method = body ? 'POST' : 'GET';
    if (limit <= 0) return [];
    // Count once. If the project shortened our first page, use its actual
    // length as the stride so concurrent reads never skip rows.
    let total: number | undefined;
    const first = `${path}&limit=${Math.min(page, limit)}&offset=0`;
    const out: T[] = await this.call(method, first, { body, onCount: (n) => { total = n; } });
    if (total !== undefined) limit = Math.min(limit, total);
    if (!out.length || (total === undefined && out.length < page)) return out;
    page = out.length;
    while (out.length < limit) {
      const count = Math.min(4, Math.ceil((limit - out.length) / page));
      const pages = await Promise.all(Array.from({ length: count }, (_, i) => {
        const offset = out.length + i * page;
        return this.call(method, `${path}&limit=${Math.min(page, limit - offset)}&offset=${offset}`, { body }) as Promise<T[]>;
      }));
      for (const rows of pages) out.push(...rows);
      if (pages.at(-1)!.length < page) break;
    }
    return out;
  }

  /** Inserts a row, or updates the one with its primary key. */
  upsert(table: string, row: unknown) {
    return this.call('POST', `/rest/v1/${table}`, { body: row, headers: { prefer: 'resolution=merge-duplicates,return=minimal' } });
  }

  /**
   * Inserts one row or several, together. One that is there already stays as it
   * is: ids are random, so it means a retry whose first try got through.
   */
  insert(table: string, rows: unknown[] | unknown) {
    return this.call('POST', `/rest/v1/${table}`, { body: rows, headers: { prefer: 'resolution=ignore-duplicates,return=minimal' } });
  }

  update(table: string, query: string, patch: unknown) {
    return this.call('PATCH', `/rest/v1/${table}?${query}`, { body: patch, headers: { prefer: 'return=minimal' } });
  }

  /** The ids of the rows it deleted: none where the filter matched nothing. */
  async remove(table: string, query: string): Promise<string[]> {
    const rows = await this.call('DELETE', `/rest/v1/${table}?${query}&select=id`, { headers: { prefer: 'return=representation' } });
    return ((rows ?? []) as { id: string }[]).map((r) => r.id);
  }

  rpc<T = any>(fn: string, args: unknown): Promise<T> {
    return this.call('POST', `/rest/v1/rpc/${fn}`, { body: args });
  }

  /** Calls an Edge Function of the project as the signed-in user. */
  invoke<T = any>(fn: string, args: unknown): Promise<T> {
    return this.call('POST', `/functions/v1/${fn}`, { body: args });
  }

  // ---- Storage ----

  private async storage(method: string, pathname: string, body?: object): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const token = await this.accessToken();
      const cached = this.cached ? this.session : undefined;
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.cfg.url.replace(/\/$/, '')}/storage/v1/object/${pathname}`, {
          method,
          headers: { apikey: this.cfg.anonKey, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: body && JSON.stringify(body),
        });
      } catch (err) {
        // A dropped connection; signing in again won't help, so auth errors pass through.
        if (attempt >= 3 || err instanceof SupabaseError) throw err;
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      if (res.ok) return res;
      const text = await res.text();
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        /* not JSON */
      }
      // Storage often answers 400 and puts the real status in the body.
      const status = Number(json?.statusCode) || res.status;
      if (status === 401 && cached) {
        this.discardCached(cached);
        continue;
      }
      if (status >= 500 && attempt < 3) {
        await new Promise((r) => setTimeout(r, attempt * 1000));
        continue;
      }
      throw new SupabaseError(`Supabase Storage: ${json?.message || json?.error || text.slice(0, 200) || res.statusText}`, status);
    }
  }

  async download(bucket: string, name: string): Promise<Buffer> {
    return Buffer.from(await (await this.storage('GET', `${bucket}/${name}`)).arrayBuffer());
  }

  /**
   * A file through a one-minute link sf-api signed for it (a team member's
   * file, storage_links). Only links into this project are fetched.
   */
  async downloadLink(link: string): Promise<Buffer> {
    const base = `${this.cfg.url.replace(/\/$/, '')}/storage/v1/object/`;
    if (!link.startsWith(`${base}sign/`)) throw new SupabaseError('That link is not to this Supabase project.', 400);
    return Buffer.from(await (await this.storage('GET', link.slice(base.length))).arrayBuffer());
  }

  /**
   * Whether anyone could download a bucket's files without signing in, asked as
   * a stranger would, with no key. For a private bucket Storage says there is no
   * such bucket; for a public one, that there is no such file.
   */
  async isPublic(bucket: string): Promise<boolean> {
    const res = await this.fetchImpl(`${this.cfg.url.replace(/\/$/, '')}/storage/v1/object/public/${bucket}/sf-doctor`, { method: 'GET' });
    if (res.ok) return true;
    const body = await res.json().catch(() => undefined);
    if (res.status === 400 || res.status === 404) {
      if (/^object not found$/i.test(body?.message)) return true;
      if (/^bucket not found$/i.test(body?.message)) return false;
    }
    throw new SupabaseError(`Could not verify whether ${bucket} is private (HTTP ${res.status}).`, res.status);
  }

  async deleteFiles(bucket: string, names: string[]) {
    for (let i = 0; i < names.length; i += 500) await this.storage('DELETE', bucket, { prefixes: names.slice(i, i + 500) });
  }
}

export function projectRef(url: string): string {
  const m = /^https:\/\/([a-z0-9]+)\.supabase\.(?:co|in)\/*$/.exec(url);
  if (!m) throw new Error(`Use a hosted Supabase URL like https://<project-ref>.supabase.co without a path or query.`);
  return m[1];
}
