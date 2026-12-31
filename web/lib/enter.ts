// Signing this browser in and out. The provider checks who it is; what it gives goes into cookies (session.ts).

import 'server-only';
import { cookies, headers } from 'next/headers';
import { mayTry } from '@/edition/limit';
import { fromHere } from './origin';
import { call, SfError, siteOf } from './provider';
import { accessIn, forget, keep, newChallenge, options, type SignIn } from './session';

/** What a sign-in that goes by another page needs when it comes back. Only this server ever reads it, and only where that ends. */
export const VERIFIER = 'sf_login_verifier';
const COMING_BACK_S = 900;

export async function origin() {
  const h = await headers();
  return `${h.get('x-forwarded-proto') ?? 'https'}://${h.get('host')}`;
}
const https = async () => (await headers()).get('x-forwarded-proto') !== 'http';

/**
 * Undefined once it worked. `refused`: what was given is no good. After `tries` (too many) and `down` (no answer) it
 * may still work.
 */
export async function signIn(given: { email: string; code: string } | { code: string; verifier: string } | { ticket: string }): Promise<'refused' | 'tries' | 'down' | undefined> {
  if (!(await mayTry(await headers()))) return 'tries';
  try {
    keep(await cookies(), await call<SignIn>('login_finish', given), await https());
  } catch (err) {
    if (err instanceof SfError) return err.code === 'busy' ? 'tries' : err.status >= 500 ? 'down' : 'refused';
    throw err;
  }
}

/**
 * Starts one: an emailed code, or the address of another page to sign in with, which it gives. Both can end at
 * /auth/callback, on the address this very page has, and nowhere else.
 */
export async function start(given: { email: string } | { with: string }, next: string): Promise<{ url?: string; error?: SfError }> {
  if (!fromHere(await headers())) return { error: new SfError('This came from another site.', 403, 'denied') };
  if (!(await mayTry(await headers()))) return { error: new SfError('Too many tries.', 429, 'tries') };
  const { verifier, challenge } = newChallenge();
  const redirect = `${siteOf(await origin())}/auth/callback?next=${encodeURIComponent(next)}`;
  try {
    const { url } = await call('login_start', { ...given, redirect, challenge });
    if (url) siteOf(url);
    (await cookies()).set(VERIFIER, verifier, { ...options(await https()), path: '/auth', maxAge: COMING_BACK_S });
    return { url };
  } catch (err) {
    if (err instanceof SfError) return { error: err };
    throw err;
  }
}

/** This browser only: the person's machines and connected agents have sign-ins of their own. */
export async function leave() {
  const jar = await cookies();
  const token = accessIn(jar);
  // One the provider did not hear of runs out by itself; this browser forgets it either way.
  if (token) await call('logout', {}, token).catch(() => {});
  forget(jar, await https());
}
