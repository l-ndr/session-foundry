// Who is signed in, in this browser: the provider's tokens, in cookies that no script on a page can read and
// that no other site's request brings along. The access token lasts an hour or so; proxy.ts renews it before a
// page needs it (gate.ts), since a page itself can't set a cookie.

import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { call, ADDRESS, SfError } from './provider.ts';
import { LOCAL } from './local.ts';

export interface SignIn { access_token: string; renew_token: string; expires: string }
export interface Jar { get(name: string): { value: string } | undefined; set(name: string, value: string, options: object): unknown }

// Ports share their cookies, so the names say which provider they are for: the local provider beside npm start has its own.
const mark = LOCAL ? 'local' : createHash('sha256').update(ADDRESS).digest('hex').slice(0, 8);
export const ACCESS = `sf_${mark}_access`;
/** The token that renews, after the time the other one runs out. */
export const RENEW = `sf_${mark}_renew`;
const YEAR = 365 * 24 * 3600;

/** Sent over https only, where that is how the app is reached. */
export const options = (https: boolean) => ({ httpOnly: true, secure: https, sameSite: 'lax' as const, path: '/' });

export function keep(jar: Jar, s: SignIn, https: boolean) {
  jar.set(ACCESS, s.access_token, { ...options(https), maxAge: YEAR });
  jar.set(RENEW, `${Date.parse(s.expires) || Date.now() + 600_000}.${s.renew_token}`, { ...options(https), maxAge: YEAR });
}
export function forget(jar: Jar, https: boolean) {
  for (const name of [ACCESS, RENEW]) jar.set(name, '', { ...options(https), maxAge: 0 });
}

/** The access token, or undefined where there is none or it has run out. */
export function accessIn(jar: Pick<Jar, 'get'>): string | undefined {
  const [, until] = /^(\d+)\./.exec(jar.get(RENEW)?.value ?? '') ?? [];
  return Number(until) > Date.now() ? jar.get(ACCESS)?.value : undefined;
}

/** Renewed this long before it runs out, so it lasts as long as what is being read. */
const EARLY_MS = 2 * 60_000;
/**
 * A token renews once, and a page asks for many things at the same time, so all of them get the one answer; those
 * that were on their way with the old cookie too, for a minute. One for the whole process: proxy.ts and the
 * pages are built apart. The next call drops what is over, not a timer: on a server that sleeps between requests,
 * such as Cloudflare's, one that was set during a request never fires, and people's sign-ins would stay here.
 */
const SHARED_MS = 60_000;
const renewing: Map<string, { asked: Promise<SignIn>; until: number }> = ((globalThis as any).sfRenewing ??= new Map());

/**
 * What to do with the sign-in a request came with: nothing (it is good), keep a new one, or forget it, since it was
 * ended. No answer is no reason to send someone to sign in again: then it stays as it is.
 */
export async function renewed(jar: Pick<Jar, 'get'>): Promise<{ in: boolean; keep?: SignIn; forget?: true }> {
  const [, until, token] = /^(\d+)\.(.+)$/s.exec(jar.get(RENEW)?.value ?? '') ?? [];
  if (!token) return { in: false };
  if (Number(until) - EARLY_MS > Date.now()) return { in: true };
  for (const [old, { until }] of renewing) if (until <= Date.now()) renewing.delete(old);
  let asked = renewing.get(token)?.asked;
  if (!asked) {
    asked = call<SignIn>('login_renew', { renew_token: token });
    renewing.set(token, { asked, until: Date.now() + SHARED_MS });
    asked.catch(() => renewing.delete(token));
  }
  try {
    return { in: true, keep: await asked };
  } catch (err) {
    return err instanceof SfError && (err.code === 'signed_out' || err.code === 'denied' || err.code === 'invalid') ? { in: false, forget: true } : { in: true };
  }
}

/** For coming back from another page (PKCE): the secret, which stays in this browser's cookie, and what is sent of it. */
export function newChallenge() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}
