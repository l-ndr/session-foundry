// Who else has access: the browsers a person let write to their sessions and attach (sf trust browser), and
// long-lived tokens for the API and MCP, the same ones `sf trust` makes. A person sees only a token's name and
// dates; the provider shows a new one once and keeps only its hash.

import 'server-only';
import { cache } from 'react';
import { DEMO, DEMO_BROWSERS, DEMO_TOKENS } from './demo';
import { has } from './provider';
import { ask } from './sf';

export interface BrowserRow { id: string; name: string; created_at: string }
export interface TokenRow { id: string; name: string; created_at: string; last_used_at?: string | null; scope?: unknown; app?: string | null }

export const access = cache(async (): Promise<{ browsers: BrowserRow[]; tokens: TokenRow[] } | undefined> =>
  DEMO ? { browsers: DEMO_BROWSERS, tokens: DEMO_TOKENS } : await has('trust') ? ask('trust') : undefined);

/** For good: a removed browser can be let in again only as a new one. A token stops working at once. */
export const remove = async (kind: 'browser' | 'token', id: string): Promise<void> => void (DEMO || await ask('trust_rm', { kind, id }));

/** Letters, digits, spaces and . @ - _, at most 60. */
export const tokenName = (s: string) => s.replace(/[^\w .@-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);

export const createToken = async (name: string): Promise<string> => DEMO ? 'sf_demo_' + 'x'.repeat(24) : (await ask('trust_token', { name })).token;
