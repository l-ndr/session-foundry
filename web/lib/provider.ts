// The sf API (api/openapi.json in session-foundry), which this app asks for everything it shows, as sf does. A
// provider is any server that answers it at an address; which one it is makes no difference here. Every call
// runs with the token of the person signed in, and the provider decides what they may see and do.

import 'server-only';
import { LOCAL, LOCAL_URL } from './local.ts';

const trim = (url: string) => url.replace(/\/+$/, '');
/** From sf's own settings (start.mjs), or from the local provider. Empty in the demo. */
export const ADDRESS = trim(LOCAL_URL ?? process.env.SF_PROVIDER ?? '');

/** A read or change that failed: what to tell the person, and the status and code it came with. */
export class SfError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
/** The provider said no to what was asked, in words for the person. */
export const saidNo = (err: unknown): err is SfError => err instanceof SfError && err.status >= 400 && err.status < 500;

/** Nothing answered: the network, or the provider itself. The page that is open stays, and says this (kept in components/dash.tsx). */
export const unanswered = () => new SfError(LOCAL ? 'The provider on this computer did not answer.' : "Your sessions can't be reached. Is this computer online?", 503);

const CODES: Record<string, number> = { invalid: 400, signed_out: 401, denied: 403, not_found: 404, conflict: 409, too_large: 413, moved: 421, busy: 429, unsupported: 501 };
const WAIT_MS = 15_000;
/** What the provider says of itself is asked for again after this long. */
const FOUND_MS = 5 * 60_000;

interface Way { base: string; headers?: Record<string, string>; operations: string[] }
interface Found extends Way { api: number; package?: string; routes?: Way[] }

/** The site of an address that a token or what sessions said may go to: https, or plain http to this computer alone. */
export function siteOf(url: string): string {
  const u = new URL(url);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))) throw new Error(`Not an address this app may use: ${u.origin}`);
  return u.origin;
}

async function send(url: string, init: RequestInit): Promise<{ status: number; body: any }> {
  // A redirect would take the token to another address.
  const res = await fetch(url, { ...init, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(WAIT_MS) }).catch(() => {
    throw unanswered();
  });
  return { status: res.status, body: await res.json().catch(() => undefined) };
}

let known: { at: number; found: Promise<Found> } | undefined;
function discovery(): Promise<Found> {
  if (known && Date.now() - known.at < FOUND_MS) return known.found;
  const found = send(`${ADDRESS}/.well-known/session-foundry.json`, {}).then(({ status, body }) => {
    if (status >= 500 || status === 429) throw unanswered();
    if (status !== 200 || typeof body?.base !== 'string' || !Array.isArray(body.operations)) throw older();
    if (body.api !== 1) throw new SfError('Your provider is newer than this app. Update the app.', 501, 'unsupported');
    // The token goes to the address's own site and nowhere else.
    for (const { base } of [body, ...(body.routes ?? [])]) if (siteOf(base) !== siteOf(ADDRESS)) throw new SfError('Your provider names another site for its operations, so nothing was sent.', 502);
    return body as Found;
  });
  known = { at: Date.now(), found };
  found.catch(() => { if (known?.found === found) known = undefined; });
  return found;
}

/** The name sf setup takes for the package that a provider names, if it is the name of a package. */
const setupName = (pkg?: string) => (pkg && /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,100}$/.test(pkg) ? pkg.replace(/^session-foundry-provider-(?=[a-z0-9-]+$)/, '') : undefined);
function older(pkg?: string) {
  const name = setupName(pkg);
  return new SfError(`Your provider is older than this app, so this does not work yet. ${name ? `Run sf setup --provider ${name} on one of your machines.` : 'It has to be updated by whoever runs it.'}`, 501, 'unsupported');
}

/** Whether the provider has an operation: some groups of them are its to leave out. */
export const has = async (op: string) => (await discovery()).operations.includes(op);

/** What every page here reads with, which a provider may leave out but this app can't do without. */
const PAGES = ['app_now', 'app_session', 'app_activity'];
/** What to do about a provider that this app does not work with yet, or undefined. */
export async function behind(): Promise<string | undefined> {
  try {
    const found = await discovery();
    return PAGES.every((op) => found.operations.includes(op)) ? undefined : older(found.package).message;
  } catch (err) {
    return err instanceof SfError && err.code === 'unsupported' ? err.message : undefined; // no answer, which the page itself will say
  }
}

/** One operation of the provider's. Without a token, for signing in. */
export async function call<T = any>(op: string, input: object, token?: string): Promise<T> {
  const found = await discovery();
  if (!found.operations.includes(op)) throw PAGES.includes(op) ? older(found.package) : new SfError('Your provider does not have this.', 501, 'unsupported');
  const way = (token && found.routes?.find((r) => r.operations.includes(op))) || found;
  const { status, body } = await send(way.base + op, {
    method: 'POST',
    headers: { ...way.headers, 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(input),
  });
  if (status === 200 && body && typeof body === 'object') return body as T;
  // Only the API's own words are for a person: what stands in front of a provider says things of its own.
  if (typeof body?.code === 'string' && Object.hasOwn(CODES, body.code) && typeof body.message === 'string') throw new SfError(body.message, CODES[body.code], body.code);
  if (status === 401) throw new SfError('This sign-in has ended. Sign in again.', 401, 'signed_out');
  if (status === 429 || status === 503) throw new SfError('Your provider is busy. Try again in a minute.', 429, 'busy');
  if (status >= 500 || status < 400) throw unanswered();
  throw new SfError(`Your provider refused this (${status}).`, status);
}

/** Every row of a list, a part at a time. `rows`: the name the answer has them under. */
export async function* parts<T = any>(ask: (input: object) => Promise<any>, input: object, rows: string): AsyncGenerator<T[]> {
  for (let next: string | undefined; ;) {
    const got = await ask({ ...input, ...(next && { next }) });
    yield got[rows] ?? [];
    if (!got.next) return;
    // The same again would go on for ever.
    if (got.next === next) throw new Error('The list does not go on.');
    next = got.next;
  }
}
export async function every<T = any>(ask: (input: object) => Promise<any>, input: object, rows: string): Promise<T[]> {
  const all: T[] = [];
  for await (const some of parts<T>(ask, input, rows)) all.push(...some);
  return all;
}

/** A command for the local provider itself, which is on this computer. Its errors are for the person at the page. */
export async function localCommand(command: string, input: object, token: string) {
  const { status, body } = await send(`${ADDRESS}/sf-local/${encodeURIComponent(command)}`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(input),
  });
  if (status === 200) return body;
  throw typeof body?.error === 'string' ? new SfError(body.error, status) : unanswered();
}

/** The bytes behind a link the provider gave. The link is enough by itself, so it gets no token. */
export async function linked(link: { url: string; headers?: Record<string, string> }): Promise<Buffer> {
  siteOf(link.url);
  // As it is stored: it is compressed already, and nothing on the way should undo or redo that. The time is for all of it.
  const res = await fetch(link.url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(120_000), headers: { ...link.headers, 'accept-encoding': 'identity' } });
  if (!res.ok) throw new Error('not in the cloud');
  return Buffer.from(await res.arrayBuffer());
}
