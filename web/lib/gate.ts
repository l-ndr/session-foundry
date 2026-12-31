// What proxy.ts runs before every page: refuses what another site's page sends, renews the sign-in when it is
// about to run out, and sends signed-out visitors of these paths to /login. The provider still checks the person
// with every call; this is only the fast path. So when it does not answer, the page goes on and
// says so itself (lib/sf.ts): someone who is signed in is not sent to sign in again.

import { NextResponse, type NextRequest } from 'next/server';
import { DEMO } from './demo';
import { foreign } from './origin';
import { forget, keep, renewed } from './session';

export const signedInFor = (paths: string[]) => async (req: NextRequest) => {
  if (foreign(req)) return new NextResponse('This came from another site.', { status: 403 });
  if (DEMO) return NextResponse.next();
  const is = await renewed(req.cookies);
  const https = (req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol).startsWith('https');
  const path = req.nextUrl.pathname;
  // The page reads the cookies of this request, so the new ones go in there as well.
  const here = { get: (name: string) => req.cookies.get(name), set: (name: string, value: string) => void (value ? req.cookies.set(name, value) : req.cookies.delete(name)) };
  if (is.keep) keep(here, is.keep, https);
  if (is.forget) forget(here, https);
  const to = new URL('/login', req.url);
  to.searchParams.set('next', path + req.nextUrl.search);
  const res = !is.in && paths.some((p) => path === p || path.startsWith(`${p}/`)) ? NextResponse.redirect(to) : NextResponse.next({ request: req });
  if (is.keep) keep(res.cookies, is.keep, https);
  if (is.forget) forget(res.cookies, https);
  return res;
};
