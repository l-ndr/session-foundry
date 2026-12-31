// Where Google, GitHub, Claude and email links return: swap the one-time
// code for a sign-in (cookies), then go on to the page the person wanted. On a
// person's own computer, sf's link comes here too (sf login --web, start.mjs).

import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import type { NextRequest } from 'next/server';
import { OWN_PROJECT } from '@/edition';
import { safeNext, whyNot } from '@/lib/origin';
import { signIn, VERIFIER } from '@/lib/enter';

// Each redirect names a path, not an address: this server calls itself localhost whatever name the browser
// used, and the sign-in's cookies are under the browser's.
export async function GET(req: NextRequest) {
  const url = req.nextUrl;
  const code = url.searchParams.get('code');
  const to = safeNext(url.searchParams.get('next'));
  // Only the browser that asked has what the code needs, so nobody can send someone else into an account of theirs.
  const jar = await cookies();
  const verifier = jar.get(VERIFIER)?.value;
  let failed: Awaited<ReturnType<typeof signIn>>;
  if (code && verifier) {
    failed = await signIn({ code, verifier });
    if (!failed) {
      jar.delete({ name: VERIFIER, path: '/auth' });
      redirect(to);
    }
  }
  // sf's link carries a ticket, <type>.<hash>, as the API gives them; an older sf's has the two apart.
  const [type, hash] = [url.searchParams.get('type'), url.searchParams.get('token_hash')];
  const ticket = url.searchParams.get('ticket') ?? (type && hash ? `${type}.${hash}` : undefined);
  // Not on a public site, where anyone could send someone a link into another account.
  if (OWN_PROJECT && ticket) {
    failed = await signIn({ ticket });
    if (!failed) redirect(to);
  }
  redirect(`/login?error=${failed && failed !== 'refused' ? failed : whyNot(url.searchParams, Boolean(verifier))}`);
}
