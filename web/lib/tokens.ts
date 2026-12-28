// Long-lived tokens for the API and MCP: the same ones `sf tokens` makes. Each
// is a sign-in of its own kept in sf_tokens; a person sees only its name and
// dates there, and deleting the row revokes it (setup/supabase/schema.sql). New ones
// come from sf-api, which shows the token once and keeps only its hash.

import 'server-only';
import { DEMO, DEMO_TOKENS } from './demo';
import { token } from './sf';
import { allRows } from './pages';
import { SUPABASE_KEY, SUPABASE_URL, supabase } from './supabase';

export interface TokenRow { id: string; name: string; created_at: string; last_used_at: string | null; scope: unknown; app: string | null }

export async function listTokens(): Promise<TokenRow[]> {
  if (DEMO) return DEMO_TOKENS;
  const db = await supabase();
  return allRows<TokenRow>((from, to, options) => db.from('sf_tokens').select('id,name,created_at,last_used_at,scope,app', options)
    .order('created_at', { ascending: false }).order('id').range(from, to));
}

/** Letters, digits, spaces and . @ - _, as sf-api allows, at most 60. */
export const tokenName = (s: string) => s.replace(/[^\w .@-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

export async function createToken(name: string, accessToken?: string): Promise<string> {
  if (DEMO) return 'sf_demo_' + 'x'.repeat(24);
  const res = await fetch(`${SUPABASE_URL}/functions/v1/sf-api/tokens`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, authorization: `Bearer ${accessToken ?? (await token())}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
    cache: 'no-store',
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.token !== 'string') throw new Error(body.error ?? `Could not make a token (${res.status}).`);
  return body.token;
}

export async function revokeToken(id: string): Promise<void> {
  if (DEMO) return;
  const db = await supabase();
  const { error } = await db.from('sf_tokens').delete().eq('id', id);
  if (error) throw new Error(error.message);
}
