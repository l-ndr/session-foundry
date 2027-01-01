import { NextResponse, type NextRequest } from 'next/server';
import { signedInFor } from './lib/gate';
import { LOCAL } from './lib/local';

const signedIn = signedInFor(['/app']);

// What the local provider has: Now, Sessions, a session and starting one. Every other page is about more machines, more people or a
// sign-in (lib/local.ts), and would only mislead there, so its address leads back to Now.
const IN_LOCAL = /^\/app(\/all|\/new|\/s\/.+|\/projects(\/.+)?)?$/;

export const proxy = (req: NextRequest) =>
  LOCAL && req.nextUrl.pathname.startsWith('/app/') && !IN_LOCAL.test(req.nextUrl.pathname) ? NextResponse.redirect(new URL('/app', req.url)) : signedIn(req);

export const config = {
  // Not for static files.
  matcher: ['/((?!_next/static|_next/image|icon.svg|logo.svg).*)'],
};
