'use server';

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { DEMO } from '@/lib/demo';
import { leave, origin, signIn, start } from '@/lib/enter';
import { safeNext } from '@/lib/origin';

// Signing in: an email code, or Google, GitHub or Claude. There is no sign-up:
// an invited person's first sign-in makes their account, and the provider
// refuses anyone else.

const WITH = ['google', 'github', 'claude'];
const EMAIL_COOKIE = 'sf_login_email';

const back = (next: string, extra: string) => `/login?next=${encodeURIComponent(next)}&${extra}`;

export async function signInWith(form: FormData) {
  const next = safeNext(form.get('next'));
  if (DEMO) redirect(next);
  const other = String(form.get('provider'));
  if (!WITH.includes(other)) redirect(back(next, 'error=provider'));
  const { url, error } = await start({ with: other }, next);
  if (error || !url) redirect(back(next, error?.code === 'unsupported' ? 'error=provider' : error?.code === 'tries' ? 'error=tries' : 'error=oauth'));
  redirect(url);
}

export async function sendCode(form: FormData) {
  const next = safeNext(form.get('next'));
  const email = String(form.get('email') ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) redirect(back(next, 'error=email'));
  if (!DEMO) {
    const { error } = await start({ email }, next);
    if (error) redirect(back(next, error.code === 'tries' ? 'error=tries' : error.code === 'busy' ? 'error=slow' : error.status >= 500 ? 'error=down' : 'error=send'));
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
    const failed = await signIn({ email, code: token });
    if (failed) redirect(back(next, `step=code&error=${failed === 'refused' ? 'code' : failed}`));
  }
  jar.delete({ name: EMAIL_COOKIE, path: '/login' });
  redirect(next);
}

export async function signOut() {
  if (!DEMO) await leave();
  redirect('/');
}
