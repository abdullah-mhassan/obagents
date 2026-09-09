/**
 * Local-only text similarity for hybrid search rerank (Memory Kernel v2 Ticket 04).
 *
 * Pure JS, no native deps, no network. Token bag-of-words with synonym
 * canonicalization so paraphrased concepts ("car" ≈ "automobile" ≈ "vehicle",
 * "buy" ≈ "purchase") score higher than unrelated lexical overlap, while exact
 * codes/names still match via shared tokens.
 *
 * v1 heuristic scope: the synonym list below is small and hand-picked, so
 * only covered paraphrases get a lift — uncovered wording ranks as if
 * lexical-only. Hybrid also only reranks what lexical retrieval found, so a
 * paraphrase sharing zero tokens with a stored Episode is not retrieved at
 * all. A full vector index would lift both limits; deferred until demand
 * proves the native-dependency cost worth it.
 */

/** Split on non-letters/numbers (mirrors FTS sanitization), lowercase. */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

/** Minimal plural handling: "cars"→"car", "purchases"→"purchase". */
function stripPlural(token: string): string {
  if (token.length > 4 && token.endsWith("ies")) {
    return `${token.slice(0, -3)}y`;
  }
  if (token.length > 3 && token.endsWith("s") && !token.endsWith("ss")) {
    return token.slice(0, -1);
  }
  return token;
}

/**
 * Synonym groups mapped to a canonical form. Query and content tokens both
 * canonicalize, so paraphrases share dimensions even with zero exact overlap.
 */
const SYNONYM_GROUPS: string[][] = [
  ["vehicle", "car", "automobile", "van", "truck"],
  ["buy", "purchase", "purchased", "purchasing", "acquire", "acquired", "bought", "buying"],
  ["break", "broke", "broken", "breakdown", "fail", "failed", "failing", "failure", "failures"],
  ["fix", "fixed", "repair", "repaired", "mend", "resolve", "resolved", "patch"],
  ["error", "bug", "fault", "exception", "issue"],
  ["quick", "fast", "rapid", "speedy", "quickly"],
  ["make", "create", "created", "build", "built"],
  ["use", "used", "utilize", "employ"],
  ["road", "highway", "street", "route"],
  ["engine", "motor"],
  ["complete", "completed", "completion", "finish", "finished", "done"],
];

const CANONICAL_MAP: Map<string, string> = (() => {
  const m = new Map<string, string>();
  for (const group of SYNONYM_GROUPS) {
    const canonical = group[0]!;
    for (const variant of group) {
      m.set(variant, canonical);
    }
  }
  return m;
})();

/** Canonicalize one token for vector space (lower + plural-strip + synonym). */
export function canonicalizeToken(token: string): string {
  const lower = token.toLowerCase();
  const direct = CANONICAL_MAP.get(lower);
  if (direct) return direct;
  const stripped = stripPlural(lower);
  return CANONICAL_MAP.get(stripped) ?? stripped;
}

/** Term-frequency vector over canonical tokens. */
export function embedText(text: string): Map<string, number> {
  const vec = new Map<string, number>();
  for (const token of tokenize(text)) {
    const canon = canonicalizeToken(token);
    vec.set(canon, (vec.get(canon) ?? 0) + 1);
  }
  return vec;
}

function dotNorm(
  a: Map<string, number>,
  b: Map<string, number>,
): { dot: number; normA: number; normB: number } {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const v of a.values()) normA += v * v;
  for (const v of b.values()) normB += v * v;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const [k, v] of small) {
    const other = large.get(k);
    if (other !== undefined) dot += v * other;
  }
  return { dot, normA: Math.sqrt(normA), normB: Math.sqrt(normB) };
}

/** Cosine similarity in [0,1]; 0 when either side is empty. */
export function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  const { dot, normA, normB } = dotNorm(a, b);
  if (normA === 0 || normB === 0) return 0;
  return dot / (normA * normB);
}

/**
 * Local vector similarity between a query and an episode's text.
 * Synchronous, offline, no network.
 */
export function vectorSimilarity(query: string, content: string): number {
  return cosineSimilarity(embedText(query), embedText(content));
}

/**
 * Exact lexical coverage for threshold filtering in lexical mode:
 * fraction of query tokens present verbatim in the content (0..1).
 */
export function lexicalCoverage(query: string, content: string): number {
  const queryTokens = tokenize(query);
  if (queryTokens.length === 0) return 0;
  const contentSet = new Set(tokenize(content));
  let matched = 0;
  for (const t of queryTokens) {
    if (contentSet.has(t)) matched++;
  }
  return matched / queryTokens.length;
}
