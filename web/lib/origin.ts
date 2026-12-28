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
