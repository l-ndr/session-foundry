import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeStateDir, sfStateDir, writeJson } from '../util.js';
import { Api, ApiError, type Fetch } from './api.js';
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
  /** Where the sf API is, when that is not where a Supabase project has it (known.json). */
  address?: string;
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

export class SupabaseError extends ApiError {
  constructor(message: string, status: number) {
    super(message, status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'invalid' : 'no_answer', status);
  }
}

interface AuthSession {
  access_token: string;
  refresh_token: string;
  expires_at?: number;
  user?: { id: string; email?: string };
}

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
export const NEEDS_SETUP = 26;

/** Whether the project was set up by an sf older than this one needs. */
export async function projectBehind(sb: Supabase): Promise<boolean> {
  try {
    const have = await sb.rpc<string>('sf_setup_version', {});
    return !(Number(have) >= NEEDS_SETUP);
  } catch (err) {
    if ((err as SupabaseError).status === 404) return true;
    throw err;
  }
}

export class Supabase {
  constructor(
    public cfg: ProjectConfig,
    private fetchImpl: Fetch = lightFetch,
    /** Has the sign-in, which this uses until everything goes through it. */
    readonly api = new Api(cfg, fetchImpl),
  ) {
    secureUrl(cfg.url);
  }

  private async call(method: string, pathname: string, opts: {
    body?: unknown; headers?: Record<string, string>; auth?: boolean; onCount?: (total: number) => void;
  } = {}, not?: string): Promise<any> {
    const headers: Record<string, string> = { apikey: this.cfg.anonKey, 'content-type': 'application/json', ...opts.headers };
    if (opts.onCount) headers.prefer = 'count=exact';
    const token = opts.auth !== false ? await this.api.accessToken(not) : undefined;
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await this.fetchImpl(this.cfg.url.replace(/\/$/, '') + pathname, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    // A saved access token that no longer works (signed out elsewhere): get a new one, once.
    if (res.status === 401 && token && !not) {
      await res.text().catch(() => undefined);
      return this.call(method, pathname, opts, token);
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
    this.signedIn(s);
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
      this.signedIn({ access_token: access, refresh_token: refresh, expires_at: Math.floor(Date.now() / 1000) + expiresIn });
      return undefined;
    }
    const tokenHash = u.searchParams.get('token_hash') ?? u.searchParams.get('token');
    if (!tokenHash) throw new Error("That link doesn't look like a Supabase sign-in link.");
    return this.verifyTokenHash(tokenHash, u.searchParams.get('type') ?? 'email');
  }

  /** Signs in with a one-time token's hash, from an emailed link or from sf-pair. */
  async verifyTokenHash(tokenHash: string, type: string) {
    const s: AuthSession = await this.call('POST', '/auth/v1/verify', { auth: false, body: { token_hash: tokenHash, type } });
    this.signedIn(s);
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

  private signedIn(s: AuthSession) {
    const user = s.user ?? tokenUser(s.access_token);
    this.api.signedIn({ access_token: s.access_token, renew_token: s.refresh_token, expires: new Date((s.expires_at ?? Date.now() / 1000 + 3000) * 1000).toISOString(), person: user! });
  }

  async userId(): Promise<string> {
    const token = await this.api.accessToken();
    const id = this.api.person?.id ?? tokenUser(token)?.id;
    if (id) return id;
    const u = await this.call('GET', '/auth/v1/user');
    return u.id;
  }

  async signOut() {
    try {
      await this.call('POST', '/auth/v1/logout?scope=local');
    } finally {
      this.api.forget();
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
  rpcRows<T>(fn: 'sf_recent_live', args: object, order: string, limit: number): Promise<T[]> {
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
}

export function projectRef(url: string): string {
  const m = /^https:\/\/([a-z0-9]+)\.supabase\.(?:co|in)\/*$/.exec(url);
  if (!m) throw new Error(`Use a hosted Supabase URL like https://<project-ref>.supabase.co without a path or query.`);
  return m[1];
}
