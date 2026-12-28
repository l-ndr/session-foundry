import type { Supabase } from './supabase.js';

/**
 * Search in the database (setup/supabase/schema.sql, "Search"): Postgres full-text
 * search for keywords, vectors from the sf-embed Edge Function for meaning,
 * merged by reciprocal rank fusion in sf_hybrid_search. Nothing runs on the
 * machine beyond the requests; the database gives new messages their vectors
 * itself, once a minute (setup/supabase/auto-embed.sql).
 */

export interface SearchHit {
  /** sf_sessions.id */
  session: string;
  /** The message that matched best; -1 for the session's title, folder or branch. */
  seq: number;
  score: number;
  keywordRank: number | null;
  semanticRank: number | null;
  role: 'user' | 'assistant' | 'title';
  snippet: string;
}

export interface SearchResult {
  /** keyword: a "phrase in quotes" asks for exact words, or there were no vectors to use. */
  mode: 'hybrid' | 'keyword';
  hits: SearchHit[];
  /** Why vectors weren't used, when they should have been. */
  vectorNote?: string;
}

/**
 * The most characters of a query the database reads (sf_hybrid_search): a search
 * costs it the query's words times the messages they are in.
 */
export const MAX_QUERY = 1000;

export async function cloudSearch(sb: Supabase, text: string, n = 20, filters: { agent?: string; account?: string; machines?: string[] } = {}): Promise<SearchResult> {
  if (text.length > MAX_QUERY) throw new Error(`That is too long to search for: ${MAX_QUERY} characters at most. Search for a few words of it.`);
  let embedding: number[] | undefined;
  let vectorNote: string | undefined;
  if (!text.includes('"')) {
    try {
      embedding = (await sb.invoke<{ embedding: number[] }>('sf-embed', { query: text })).embedding;
    } catch (err) {
      vectorNote = `vectors are unavailable (${(err as Error).message})`;
    }
  }
  const limit = Math.min(n, 100);
  const rows = await sb.rpcRows<any>('sf_hybrid_search', {
    query_text: text,
    query_embedding: embedding ? `[${embedding.join(',')}]` : null,
    match_count: limit,
    filter_agent: filters.agent,
    filter_account: filters.account,
    filter_machines: filters.machines,
  }, 'score.desc,session_id.asc', limit);
  const hits = (rows ?? []).map((r) => ({
    session: r.session_id,
    seq: r.seq,
    score: r.score,
    keywordRank: r.keyword_rank ?? null,
    semanticRank: r.semantic_rank ?? null,
    role: r.role,
    snippet: (r.snippet ?? '').replace(/\s+/g, ' ').trim(),
  }));
  return { mode: embedding ? 'hybrid' : 'keyword', hits, ...(vectorNote ? { vectorNote } : {}) };
}
