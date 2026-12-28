// Supabase clients that keep the sign-in in cookies, so server components,
// server actions and the proxy all see the same user. Only the publishable
// key lives here: what each user can read is decided by row-level security.

import { createServerClient } from '@supabase/ssr';
import { cookies, headers } from 'next/headers';
import type { NextRequest, NextResponse } from 'next/server';
import { LOCAL, LOCAL_KEY, LOCAL_URL } from './local';

export const SUPABASE_URL = LOCAL_URL ?? process.env.NEXT_PUBLIC_SUPABASE_URL!;
export const SUPABASE_KEY = LOCAL_KEY ?? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;

/**
 * How the sign-in's cookies are kept: sent over https only where that is how the app is reached, and under
 * sf local out of every script's reach. On a Supabase project the page reads them itself, to write to a
 * session and to hear of changes (lib/live.ts, components/refresh.tsx), so there they can't be.
 */
const kept = (https: boolean) => ({ secure: https, httpOnly: LOCAL });

/**
 * Whether a sign-in check failed because Supabase gave no answer to it. That says nothing about the person,
 * who may well be signed in, so it is no reason to send them to sign in again.
 */
export const noAnswer = (error: { status?: number } | null) => !!error && (!error.status || error.status >= 500 || error.status === 429);

/** For server components and actions. Cookie writes fail in a component and are done by the proxy instead. */
export async function supabase() {
  const jar = await cookies();
  return createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookieOptions: kept((await headers()).get('x-forwarded-proto') !== 'http'),
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (list) => {
        try {
          for (const { name, value, options } of list) jar.set(name, value, options);
        } catch {
          // A server component can't set cookies; proxy.ts has refreshed them already.
        }
      },
    },
  });
}

/** For proxy.ts: reads the request's cookies and writes refreshed ones to the response. */
export function supabaseFor(req: NextRequest, res: () => NextResponse) {
  let out = res();
  const client = createServerClient(SUPABASE_URL, SUPABASE_KEY, {
    cookieOptions: kept(req.nextUrl.protocol === 'https:'),
    cookies: {
      getAll: () => req.cookies.getAll(),
      setAll: (list, headers) => {
        for (const { name, value } of list) req.cookies.set(name, value);
        out = res();
        for (const { name, value, options } of list) out.cookies.set(name, value, options);
        for (const [k, v] of Object.entries(headers ?? {})) out.headers.set(k, v);
      },
    },
  });
  return { client, response: () => out };
}
