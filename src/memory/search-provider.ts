/**
 * SearchProvider seam for hybrid search (Memory Kernel v2 Ticket 04).
 *
 * Lexical provider preserves today's BM25 order exactly. Hybrid provider
 * reranks lexically retrieved candidates with local-only vectors (no native
 * deps, no network). Pipeline: lexical retrieve → vector rerank → dedup →
 * recency fallback (fallback lives in fts.ts; dedup helper shared).
 */

import type { SearchHit } from "./fts.js";
import { vectorSimilarity } from "./embeddings.js";

export const HYBRID_SEARCH_ENV = "OBAGENTS_HYBRID_SEARCH";

function envEnabled(): boolean {
  const raw = process.env[HYBRID_SEARCH_ENV];
  if (!raw) return false;
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

/**
 * Flag resolution: explicit per-call override wins, otherwise the
 * OBAGENTS_HYBRID_SEARCH env flag. Defaults to false (today's lexical order).
 */
export function isHybridSearchEnabled(override?: boolean): boolean {
  if (override !== undefined) return override;
  return envEnabled();
}

export type SearchProviderName = "lexical" | "hybrid";

export interface SearchProvider {
  readonly name: SearchProviderName;
  rerank(query: string, hits: SearchHit[]): SearchHit[];
}

/** Shared hit text for scoring: content plus tags when present. */
export function hitSearchText(hit: SearchHit): string {
  return hit.tags ? `${hit.content} ${hit.tags}` : hit.content;
}

class LexicalSearchProvider implements SearchProvider {
  readonly name: SearchProviderName = "lexical";
  rerank(_query: string, hits: SearchHit[]): SearchHit[] {
    // Flag off = today's BM25 order exactly: identity, no vector work.
    return hits;
  }
}

class HybridSearchProvider implements SearchProvider {
  readonly name: SearchProviderName = "hybrid";
  rerank(query: string, hits: SearchHit[]): SearchHit[] {
    // Local-only vector rerank: cosine over canonical token vectors,
    // BM25 rank (more negative first) then newest id as deterministic tiebreak.
    const scored = hits.map((hit) => ({
      hit,
      sim: vectorSimilarity(query, hitSearchText(hit)),
    }));
    scored.sort((a, b) => {
      if (b.sim !== a.sim) return b.sim - a.sim;
      if (a.hit.rank !== b.hit.rank) return a.hit.rank - b.hit.rank;
      return b.hit.id - a.hit.id;
    });
    return scored.map((s) => s.hit);
  }
}

const lexicalProvider: SearchProvider = new LexicalSearchProvider();
const hybridProvider: SearchProvider = new HybridSearchProvider();

export function getSearchProvider(hybrid?: boolean): SearchProvider {
  return isHybridSearchEnabled(hybrid) ? hybridProvider : lexicalProvider;
}

/** Dedup by episode id, keeping the first occurrence (order-preserving). */
export function deduplicateHits(hits: SearchHit[]): SearchHit[] {
  const seen = new Set<number>();
  const out: SearchHit[] = [];
  for (const hit of hits) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    out.push(hit);
  }
  return out;
}
