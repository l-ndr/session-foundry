// Where Google, GitHub, Claude and email links return: swap the one-time
// code for a session (cookies), then go on to the page the person wanted. On a
// person's own computer, sf's link comes here too (sf login --web, start.mjs).

import type { EmailOtpType } from '@supabase/supabase-js';
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { OWN_PROJECT } from '@/edition';
import { safeNext } from '@/lib/origin';
import { supabase } from '@/lib/supabase';

// Each redirect names a path, not an address: this server calls itself localhost whatever name the browser
// used, and the session's cookies are under the browser's.
export async function GET(req: NextRequest) {
  const url = req.nextUrl;
  const code = url.searchParams.get('code');
  const to = safeNext(url.searchParams.get('next'));
  if (code) {
    const db = await supabase();
    const { error } = await db.auth.exchangeCodeForSession(code);
    if (!error) redirect(to);
  }
  // sf's link carries a ticket, <type>.<hash>, as the API gives them; an older sf's has the two apart.
  const ticket = /^(\w+)\.(.+)$/.exec(url.searchParams.get('ticket') ?? '');
  const token_hash = ticket?.[2] ?? url.searchParams.get('token_hash');
  // Not on a public site, where anyone could send someone a link into another account.
  if (OWN_PROJECT && token_hash) {
    const db = await supabase();
    const { error } = await db.auth.verifyOtp({ token_hash, type: (ticket?.[1] ?? url.searchParams.get('type')) as EmailOtpType });
    if (!error) redirect(to);
  }
  // What Supabase says when the database refuses a new account: this one was not invited.
  const refused = /saving new user/i.test(url.searchParams.get('error_description') ?? '');
  redirect(`/login?error=${refused ? 'invite' : 'callback'}`);
}
