import { MAX_SEARCH } from '../../../api/groups.js';
import type { Api } from './api.js';

/**
 * Search in every machine's sessions, by words and by meaning, which is the provider's work
 * (store_search): nothing runs on the machine beyond the request.
 */

export interface SearchHit {
  /** The session's id in the cloud. */
  session: string;
  /** The message that matched best; -1 for the session's title, folder or branch. */
  seq: number;
  score: number;
  keywordRank: number | null;
  semanticRank: number | null;
  role: string;
  snippet: string;
}

export interface SearchResult {
  /** keyword: a "phrase in quotes" asks for exact words, or the provider could not search by meaning. */
  mode: 'hybrid' | 'keyword';
  hits: SearchHit[];
  /** Why it was not searched by meaning, when it should have been. */
  vectorNote?: string;
}

/** The most characters of a query: a search costs the query's words times the messages they are in. */
export const MAX_QUERY = MAX_SEARCH;

export async function cloudSearch(api: Api, text: string, n = 20, filters: { agent?: string; account?: string; machines?: string[] } = {}): Promise<SearchResult> {
  if (text.length > MAX_QUERY) throw new Error(`That is too long to search for: ${MAX_QUERY} characters at most. Search for a few words of it.`);
  const r = await api.call('store_search', { text, limit: Math.min(n, 100), ...filters });
  const hits = r.hits.map((r) => ({
    session: r.session_id,
    seq: r.seq,
    score: r.score,
    keywordRank: r.keyword_rank ?? null,
    semanticRank: r.semantic_rank ?? null,
    role: r.role,
    snippet: (r.snippet ?? '').replace(/\s+/g, ' ').trim(),
  }));
  return { mode: r.mode, hits, ...(r.note && { vectorNote: r.note }) };
}
