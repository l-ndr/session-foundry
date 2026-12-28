// What proxy.ts runs before every page: refreshes the Supabase sign-in cookies
// (tokens last an hour) and sends signed-out visitors of these paths to /login.
// Pages still check the user themselves; this is only the fast path. So when
// Supabase does not answer the check, the page goes on and says so itself
// (lib/sf.ts): someone who is signed in is not sent to sign in again.

import { NextResponse, type NextRequest } from 'next/server';
import { DEMO } from './demo';
import { noAnswer, supabaseFor } from './supabase';

export const signedInFor = (paths: string[]) => async (req: NextRequest) => {
  if (DEMO) return NextResponse.next();
  const { client, response } = supabaseFor(req, () => NextResponse.next({ request: req }));
  const { data, error } = await client.auth.getClaims().catch(() => ({ data: null, error: {} }));
  const path = req.nextUrl.pathname;
  if (!data?.claims && !noAnswer(error) && paths.some((p) => path === p || path.startsWith(`${p}/`))) {
    const to = new URL('/login', req.url);
    to.searchParams.set('next', path + req.nextUrl.search);
    return NextResponse.redirect(to);
  }
  return response();
};
