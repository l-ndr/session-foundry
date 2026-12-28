'use server';

import type { Provider } from '@supabase/supabase-js';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { DEMO } from '@/lib/demo';
import { safeNext } from '@/lib/origin';
import { supabase } from '@/lib/supabase';

// Signing in: an email code, or Google, GitHub or Claude. There is no sign-up:
// an invited person's first sign-in makes their account, and the database
// refuses anyone else (sf_guard_signup). Claude is a custom OIDC provider in Supabase Auth
// (issuer https://identity.anthropic.com/users), named custom:claude there.

const PROVIDERS: Record<string, Provider> = { google: 'google', github: 'github', claude: 'custom:claude' as Provider };
const EMAIL_COOKIE = 'sf_login_email';

const back = (next: string, extra: string) => `/login?next=${encodeURIComponent(next)}&${extra}`;

export async function origin() {
  const h = await headers();
  return `${h.get('x-forwarded-proto') ?? 'https'}://${h.get('host')}`;
}

export async function signInWith(form: FormData) {
  const next = safeNext(form.get('next'));
  if (DEMO) redirect(next);
  const provider = PROVIDERS[String(form.get('provider'))];
  if (!provider) redirect(back(next, 'error=provider'));
  const db = await supabase();
  const { data, error } = await db.auth.signInWithOAuth({
    provider,
    options: { redirectTo: `${await origin()}/auth/callback?next=${encodeURIComponent(next)}` },
  });
  if (error || !data.url) redirect(back(next, 'error=oauth'));
  redirect(data.url);
}

export async function sendCode(form: FormData) {
  const next = safeNext(form.get('next'));
  const email = String(form.get('email') ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) redirect(back(next, 'error=email'));
  if (!DEMO) {
    const db = await supabase();
    const { error } = await db.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: `${await origin()}/auth/callback?next=${encodeURIComponent(next)}` } });
    if (error) redirect(back(next, error.status === 429 ? 'error=slow' : 'error=send'));
  }
  // The address waits in a short-lived cookie, not the URL, for the code step.
  (await cookies()).set(EMAIL_COOKIE, email, { httpOnly: true, secure: (await origin()).startsWith('https:'), sameSite: 'lax', maxAge: 900, path: '/login' });
  redirect(back(next, 'step=code'));
}

export async function verifyCode(form: FormData) {
  const next = safeNext(form.get('next'));
  const jar = await cookies();
  const email = jar.get(EMAIL_COOKIE)?.value;
  const token = String(form.get('code') ?? '').replace(/\s/g, '');
  if (!email) redirect(back(next, 'error=expired'));
  if (!/^\d{6,10}$/.test(token)) redirect(back(next, 'step=code&error=code'));
  if (!DEMO) {
    const db = await supabase();
    const { error } = await db.auth.verifyOtp({ email, token, type: 'email' });
    if (error) redirect(back(next, 'step=code&error=code'));
  }
  jar.delete({ name: EMAIL_COOKIE, path: '/login' });
  redirect(next);
}

export async function signOut() {
  // This browser only: the default ends every sign-in of the account, and the
  // person's machines and connected agents have theirs from it too.
  if (!DEMO) await (await supabase()).auth.signOut({ scope: 'local' });
  redirect('/');
}
