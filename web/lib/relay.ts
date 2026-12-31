// What a page's own scripts ask while it is open (lib/live.ts, components/refresh.tsx): they ask this server, which
// asks the provider. So no script ever holds the sign-in, and the provider needs to know nothing of browsers.

import 'server-only';
import { fromHere } from './origin.ts';
import { call, SfError } from './provider.ts';

/** Only what writing to a session, attaching to it and hearing of changes take. Everything else is a page's or a form's. */
const OPS = ['access', 'trust', 'pair_claim', 'ls', 'commands_send', 'commands_done', 'replies', 'live'];
const MAX = 200_000;

const say = (status: number, body: object) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export async function relay(req: Request, op: string, token: string | undefined): Promise<Response> {
  // The cookies come along whatever page asks, so only this app's own may.
  if (!fromHere(req.headers)) return say(403, { code: 'denied', message: 'This came from another site.' });
  if (!OPS.includes(op)) return say(501, { code: 'unsupported', message: 'A page has no use for this.' });
  if (!token) return say(401, { code: 'signed_out', message: 'You are signed out. Sign in again.' });
  const text = await req.text();
  if (text.length > MAX) return say(413, { code: 'too_large', message: 'That is too long to send.' });
  let input: unknown;
  try {
    input = JSON.parse(text);
  } catch {
    // Said below.
  }
  if (!input || typeof input !== 'object') return say(400, { code: 'invalid', message: 'The request is not a JSON object.' });
  try {
    return say(200, await call(op, input, token));
  } catch (err) {
    if (err instanceof SfError) return say(err.status, { code: err.code, message: err.message });
    throw err;
  }
}
