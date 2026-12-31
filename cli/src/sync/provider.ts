import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { makeStateDir, PACKAGE_ROOT, sfStateDir, writeJson } from '../util.js';
import type { Fetch } from './api.js';
import { lightFetch } from './http.js';

/**
 * The provider this machine is signed in to: its address and this machine's place there, in provider.json
 * (cli/native/src/store.rs reads the same file). A provider is any server that answers the sf API at an address,
 * and sf knows none by name, but for the one it had before it asked for addresses: what is left of that is in
 * known.json and here.
 */

export interface ProviderConfig {
  /** Where the sf API is: its /.well-known/session-foundry.json says the rest. */
  address: string;
  /** The website this machine joined through, as sf login takes it, where that names another address than its own. */
  site?: string;
  email?: string;
  machineId?: string;
  machineName?: string;
  /** When this machine first signed in there. */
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

/** How sf found a provider before providers had addresses. */
export const known: { settings: string; host: string; path: string; setup: string } = JSON.parse(readFileSync(path.join(PACKAGE_ROOT, 'cli/src/sync/known.json'), 'utf8'));

const file = (name = 'provider.json') => path.join(sfStateDir(), name);
const trim = (url: string) => url.replace(/\/+$/, '');

function read(name?: string): any {
  try {
    return JSON.parse(readFileSync(file(name), 'utf8'));
  } catch {
    return undefined;
  }
}

/** The settings of a machine that signed in before there were addresses, which carries on. */
function before(): ProviderConfig | undefined {
  const { url, anonKey: _, ...rest } = read(known.settings) ?? {};
  return typeof url === 'string' && url ? { ...rest, address: rest.address ?? trim(url) + known.path } : undefined;
}

export function loadProvider(): ProviderConfig | undefined {
  const saved = read() ?? before();
  const address = process.env.SF_PROVIDER || saved?.address;
  return address ? { ...saved, address: trim(address) } : undefined;
}

export function saveProvider(cfg: ProviderConfig) {
  // An sf from then would take this machine's sign-in to the address it had, so that goes once it is another.
  if ((before()?.address ?? cfg.address) !== cfg.address) rmSync(file(known.settings), { force: true });
  makeStateDir();
  writeJson(file(), cfg, true);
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

/** What brings a provider up to date: its own setup program, by the short name that sf's own packages have. */
export const setupCommand = (pkg: string) => `sf setup --provider ${pkg.replace(/^session-foundry-(?=[a-z0-9-]+$)/, '')}`;

/** The name of a package on npm, and nothing else that could be said in its place. */
export const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]{0,100}$/;

/** Where a provider says what it is and where its operations are. */
export const DISCOVERY = '/.well-known/session-foundry.json';

/**
 * sf login <address>: which provider that is. Usually the one that answers there; a website can still name
 * another address, in the words from before providers had them. Whoever names an address trusts it with their
 * sessions: https only, and no redirect is followed to another one.
 */
export async function providerAt(typed: string, fetchImpl: Fetch = lightFetch): Promise<Pick<ProviderConfig, 'address' | 'site'>> {
  const full = /^https?:\/\//i.test(typed) ? typed : `https://${typed}`;
  const at = URL.canParse(full) ? new URL(full) : undefined;
  // A code given here would end up in the shell's history, and is no address.
  if (!at || (!at.hostname.includes('.') && at.hostname !== 'localhost') || at.search || at.hash) {
    throw new Error(`"${typed}" is not an address, such as sessionfoundry.ai. A code goes in when sf login asks for it.`);
  }
  siteOf(at.href);
  const bare = at.pathname === '/' && at.hostname.endsWith(known.host);
  const address = trim(at.origin + at.pathname) + (bare ? known.path : '');
  const res = await fetchImpl(address + DISCOVERY).catch((err: Error) => {
    throw new Error(`Could not reach ${at.host}: ${err.message}`);
  });
  const says = res.ok ? await res.json().catch(() => undefined) : undefined;
  if (typeof says?.base === 'string') return { address, site: undefined };
  if (typeof says?.url === 'string') return { address: siteOf(says.url) + known.path, site: at.protocol === 'https:' ? at.host : at.origin };
  throw new Error(`${at.host} does not answer as a Session Foundry provider. Check the address${address.endsWith(known.path) ? `; if it is your own project, run ${known.setup}` : ''}.`);
}
