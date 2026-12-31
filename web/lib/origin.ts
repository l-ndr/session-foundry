/**
 * Where to go after sign-in: only a page on this site, so a link can't send someone
 * elsewhere. Browsers read "/\evil.com" and "/<tab>/evil.com" as another site too, so
 * the address is worked out the way they do it, not matched as text.
 */
export function safeNext(next: unknown): string {
  const here = 'https://here.invalid';
  if (typeof next !== 'string' || !next.startsWith('/') || !URL.canParse(next, here)) return '/app';
  const to = new URL(next, here);
  const path = to.pathname + to.search;
  return to.origin === here && !path.startsWith('//') ? path : '/app';
}

/**
 * Whether a request came from a page of this app. A browser says with every POST which site the page is on, so
 * another site's page, whose request may bring this app's cookies along, is told apart by it.
 */
export function fromHere(headers: Headers): boolean {
  const from = headers.get('origin');
  return Boolean(from) && URL.canParse(from!) && new URL(from!).host === (headers.get('x-forwarded-host') ?? headers.get('host'));
}

/**
 * Whether to refuse a request before anything looks at it: one that may change something and is from another
 * site. One with no Origin is no browser's; it is refused if it has a sign-in all the same.
 */
export function foreign(req: { method: string; headers: Headers }): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return false;
  return req.headers.has('origin') ? !fromHere(req.headers) : /(^|;\s*)sf_\w+_(access|renew)=/.test(req.headers.get('cookie') ?? '');
}

/**
 * What to say (ERRORS of the sign-in page) when a link or another site came back to /auth/callback and nobody got
 * signed in. `asked`: whether this browser has what it kept when it asked for the sign-in. A code without it is a
 * good link, opened in another browser or on another device than the one that asked, and it is used up now.
 */
export function whyNot(said: URLSearchParams, asked: boolean): 'invite' | 'browser' | 'callback' {
  // A new account that the provider refuses.
  if (/saving new user/i.test(said.get('error_description') ?? '')) return 'invite';
  return said.has('code') && !asked ? 'browser' : 'callback';
}
