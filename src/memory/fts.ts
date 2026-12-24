import type { DatabaseType } from "./db.js";
import type { Episode, MirroredInProse } from "./schema.js";
import { decodeProjectTag, escapeLike, projectHashForScope, toScope } from "./project-tag.js";
import { kickOpportunisticBackfill, scopedNeutralClause, scopedStrictClause } from "./backfill.js";
import {
  normalizeMetadata,
  normalizeRunId,
  normalizeUserId,
  scopeMatchClauses,
  type MemoryScope,
} from "./scope.js";
import {
  NEAR_DUPLICATE_JACCARD_THRESHOLD,
  CONSOLIDATION_TRIGGER_THRESHOLD,
  CONSOLIDATION_DEDUP_TRIGGER,
} from "../utils/constants.js";
import { appendEpisodeToJsonl } from "./jsonl.js";
import { logger } from "../utils/logger.js";
import { lexicalCoverage, vectorSimilarity } from "./embeddings.js";
import {
  deduplicateHits,
  getSearchProvider,
  hitSearchText,
  isHybridSearchEnabled,
} from "./search-provider.js";

export type EpisodeSource = "consolidation" | "skill" | "action" | string;

export interface AddEpisodeInput {
  agentName: string;
  source: EpisodeSource;
  content: string;
  tags?: string | string[] | null;
  supersedes?: number | null;
  /** Optional user dimension; omitted/blank means local owner (NULL). */
  userId?: string | null;
  /** Optional run dimension; omitted/blank means durable (NULL). */
  runId?: string | null;
  /** Optional freeform metadata (stored as TEXT, JSON when object). */
  metadata?: string | Record<string, unknown> | null;
  /**
   * Typed scope fast path (Ticket 02): explicit entry type and project scope,
   * threaded from recordMemoryEntry's encode site so the new columns and the
   * legacy tag are derived from the same values. Either may be omitted, in
   * which case the compound `tags` string is decoded instead (first-comma
   * split), so direct tags-only callers still get populated columns.
   */
  entryType?: string | null;
  /** Explicit project scope; null/undefined falls back to decoding `tags`. */
  project?: string | null;
  /**
   * Internal (Deep Writer only): when true, defer the JSONL mirror so the
   * caller can set the final mirrored flag first and mirror once with the
   * correct row (avoids a stale NULL line). Used by recordMemoryEntry.
   */
  skipJsonlMirror?: boolean;
}

export interface SearchHit extends Episode {
  rank: number;
  superseded_by: number | null;
}

function normalizeTags(tags?: string | string[] | null): string | null {
  if (tags == null) return null;
  if (typeof tags === "string") return tags.length === 0 ? null : tags;
  const joined = tags.join(",");
  return joined.length === 0 ? null : joined;
}

export function addEpisode(db: DatabaseType, input: AddEpisodeInput): Episode {
  const tags = normalizeTags(input.tags);
  const userId = normalizeUserId(input.userId);
  const runId = normalizeRunId(input.runId);
  const metadata = normalizeMetadata(input.metadata);
  // Direct inserts always land as unknown (NULL); only the Deep Writer sets
  // 0/1 via setEpisodeMirrored after the MEMORY.md mirror attempt.
  const mirrored: MirroredInProse = null;
  // Typed-scope dual-write (Ticket 02): the legacy `tags` compound is kept
  // permanently as the interchange shape, and the new columns are populated
  // from the same encode site — explicit entryType/project first, falling
  // back to decoding the tags string so tags-only callers stay populated.
  const decoded = decodeProjectTag(tags);
  const entryType = input.entryType ?? decoded.type;
  const scope = input.project ?? decoded.scope;
  const projectHash = scope === null || scope === undefined ? null : projectHashForScope(scope);
  const info = db
    .prepare(
      "INSERT INTO episodes (agent_name, source, content, tags, supersedes, user_id, run_id, metadata, mirrored_in_prose, entry_type, project_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      input.agentName,
      input.source,
      input.content,
      tags,
      input.supersedes ?? null,
      userId,
      runId,
      metadata,
      mirrored,
      entryType,
      projectHash,
    ) as {
    lastInsertRowid: number;
  };
  const row = db
    .prepare("SELECT * FROM episodes WHERE id = ?")
    .get(info.lastInsertRowid) as Episode;
  if (!input.skipJsonlMirror) {
    mirrorEpisode(db, input.agentName, row);
  }
  // Ticket 03 opportunistic backfill: one small bounded batch, best-effort,
  // never a full migration inside a write. Consolidation rides along for free
  // because it writes through this same choke point.
  kickOpportunisticBackfill(db);
  return row;
}

function mirrorEpisode(db: DatabaseType, agentName: string, row: Episode): void {
  if (db.name === ":memory:" || db.name === "") return;
  try {
    appendEpisodeToJsonl(agentName, row);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.warning(`episodes.jsonl mirror failed for agent "${agentName}": ${msg}`);
  }
}

/**
 * Mark one episode's prose-mirror flag (Ticket 06). 1=mirrored in MEMORY.md,
 * 0=unmirrored (mirror skipped). Keeps SQL in the fts layer; the Deep Episode
 * writer calls this after the prose mirror attempt.
 */
export function setEpisodeMirrored(db: DatabaseType, id: number, mirrored: 0 | 1): void {
  db.prepare("UPDATE episodes SET mirrored_in_prose = ? WHERE id = ?").run(mirrored, id);
}

export function getEpisode(db: DatabaseType, id: number): Episode | undefined {
  return db.prepare("SELECT * FROM episodes WHERE id = ?").get(id) as
    | Episode
    | undefined;
}

export function findMemoryEpisodeByContent(
  db: DatabaseType,
  agentName: string,
  content: string,
  scope: MemoryScope = {},
  type?: string,
): Episode | undefined {
  // Scope Containment: only undefined/null means "no scope filter"
  // (wildcard for the dedup probe). Blank "" coerces via toScope to the
  // Global Scope sentinel, matching the decay/tree/search paths — never a
  // wildcard over all projects.
  const strictScope =
    scope.project !== undefined && scope.project !== null
      ? scopedStrictClause(db, toScope(scope.project), "e")
      : { clause: "", params: [] as string[] };
  const projectClause = strictScope.clause;
  const projectParams = strictScope.params;
  const { clause: scopeClause, params: scopeParams } = scopeMatchClauses(scope, "e");
  let typeClause = "";
  const typeParams: string[] = [];
  if (type) {
    // Escape LIKE wildcards so a crafted `type` cannot widen the dedup match.
    const escapedType = escapeLike(type);
    const esc = "ESCAPE '\\'";
    typeClause = `AND (e.tags = ? OR e.tags LIKE ? ${esc} OR e.tags LIKE ? ${esc} OR e.tags LIKE ? ${esc})`;
    typeParams.push(type, `${escapedType},%`, `%,${escapedType}`, `%,${escapedType},%`);
  }
  return db
    .prepare(
      `SELECT e.* FROM episodes e WHERE e.agent_name = ? AND e.source = 'memory' AND e.content = ? AND NOT EXISTS (SELECT 1 FROM episodes s WHERE s.supersedes = e.id) ${typeClause} ${projectClause} ${scopeClause} ORDER BY e.id DESC LIMIT 1`,
    )
    .get(agentName, content, ...typeParams, ...projectParams, ...scopeParams) as Episode | undefined;
}

export function listEpisodes(
  db: DatabaseType,
  agentName?: string,
  limit = 100,
): Episode[] {
  if (agentName) {
    return db
      .prepare("SELECT * FROM episodes WHERE agent_name = ? ORDER BY id DESC LIMIT ?")
      .all(agentName, limit) as Episode[];
  }
  return db
    .prepare("SELECT * FROM episodes ORDER BY id DESC LIMIT ?")
    .all(limit) as Episode[];
}

function sanitizeFtsQuery(query: string): string {
  const tokens = query.split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

export interface SearchOptions {
  agentName?: string;
  limit?: number;
  /**
   * Top-k cap; takes precedence over legacy `limit` when present.
   * snake_case follows the Mem0 `top_k` convention used by the MCP tools.
   */
  top_k?: number;
  /**
   * Minimum relevance in [0,1] to keep a hit. Lexical mode uses exact token
   * coverage, hybrid mode uses local vector cosine. Undefined means no filter
   * (today's behavior).
   */
  threshold?: number;
  /** Per-call hybrid override; undefined falls back to OBAGENTS_HYBRID_SEARCH. */
  hybrid?: boolean;
  /**
   * Active Knowledge only: exclude archived_by rows and superseded originals.
   * Raw search defaults false (history with superseded_by labels preserved);
   * consult passes true in both modes.
   */
  activeOnly?: boolean;
  project?: string;
  global?: boolean;
  fallbackRecent?: boolean;
  /** Optional user dimension; omitted means local owner, never wildcard. */
  userId?: string | null;
  /** Optional run dimension; omitted means durable, never wildcard. */
  runId?: string | null;
  /**
   * Optional exact key/value metadata filter. Keys must be simple identifiers
   * (`[A-Za-z0-9_-]+`); values compare with `json_extract` equality, so only
   * Episodes whose stored metadata is a JSON object containing the pair match.
   * Plain-string metadata never matches a filter. Omitted means no filtering.
   */
  metadataFilter?: Record<string, string>;
  /**
   * Mirrored-flag dedup (Ticket 06): when true, exclude only rows with
   * `mirrored_in_prose = 1` (already in MEMORY.md). NULL (pre-v5 unknown) and
   * 0 (mirror-skipped) stay visible — never silently hidden. Default off:
   * order and results byte-identical to today.
   */
  unmirroredOnly?: boolean;
}

export function resolveEffectiveLimit(options: SearchOptions, fallback: number): number {
  if (typeof options.top_k === "number") return options.top_k;
  if (typeof options.limit === "number") return options.limit;
  return fallback;
}

function activeKnowledgeClause(activeOnly?: boolean): string {
  if (!activeOnly) return "";
  return "AND e.archived_by IS NULL AND NOT EXISTS (SELECT 1 FROM episodes s WHERE s.supersedes = e.id)";
}

function passesThreshold(
  query: string,
  hit: SearchHit,
  threshold: number | undefined,
  hybridEnabled: boolean,
): boolean {
  if (threshold === undefined || threshold === null) return true;
  if (!(threshold > 0)) return true;
  if (threshold > 1) return false;
  const score = hybridEnabled
    ? vectorSimilarity(query, hitSearchText(hit))
    : lexicalCoverage(query, hitSearchText(hit));
  return score >= threshold;
}

function agentProjectFilter(options: SearchOptions): {
  clause: string;
  params: (string | number)[];
} {
  // Scope Containment: undefined coerces to the Global Scope sentinel via
  // toScope (the write-path rule), so an unlinked cwd reads Global Scope
  // only. The explicit `global: true` flag stays the sole all-scopes read.
  // Ticket 03: hybrid `(hash OR legacy)` keeps Active Knowledge exact in
  // mixed migrated/unmigrated state. Search/tree intentionally stay hybrid
  // in all states (no completion probe) so neutral-row visibility stays
  // exact; see scopedNeutralClause.
  const projectMatch = options.global
    ? { clause: "", params: [] as string[] }
    : scopedNeutralClause(toScope(options.project), "e");
  // Scope Containment per dimension: user/run filters are always restrictive.
  // Omitted user is local owner, omitted run is durable — never a wildcard,
  // even when `global` widens the project dimension.
  const scopeMatch = scopeMatchClauses({ userId: options.userId, runId: options.runId }, "e");
  const metadataMatch = metadataFilterClause(options.metadataFilter);
  const mirroredMatch = mirroredFilterClause(options.unmirroredOnly);
  const params: (string | number)[] = [];
  if (options.agentName) params.push(options.agentName);
  params.push(...projectMatch.params);
  params.push(...scopeMatch.params);
  params.push(...metadataMatch.params);
  params.push(...mirroredMatch.params);
  return {
    clause: `${options.agentName ? "AND e.agent_name = ?" : ""} ${projectMatch.clause} ${scopeMatch.clause} ${metadataMatch.clause} ${mirroredMatch.clause}`,
    params,
  };
}

/**
 * Mirrored-flag filter (Ticket 06). On (`unmirroredOnly: true`) excludes only
 * `mirrored_in_prose = 1` rows; NULL (pre-v5 unknown) and 0 (mirror-skipped)
 * stay visible. Off/falsy returns an empty clause so default searches keep
 * byte-identical order and results.
 */
export function mirroredFilterClause(unmirroredOnly?: boolean): {
  clause: string;
  params: (string | number)[];
} {
  if (!unmirroredOnly) return { clause: "", params: [] };
  return {
    clause: "AND (e.mirrored_in_prose IS NULL OR e.mirrored_in_prose != 1)",
    params: [],
  };
}

/**
 * Exact key/value filter over the JSON-object metadata column. Key names are
 * validated to identifier shape so the `json_extract` path cannot break out;
 * values ride as bound params. Absent/empty filter is a no-op (no filtering).
 */
function metadataFilterClause(filter: Record<string, string> | undefined): {
  clause: string;
  params: string[];
} {
  if (!filter || typeof filter !== "object") return { clause: "", params: [] };
  const entries = Object.entries(filter).filter(
    ([k, v]) => typeof k === "string" && typeof v === "string",
  );
  if (entries.length === 0) return { clause: "", params: [] };
  const clauses: string[] = [];
  const params: string[] = [];
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      throw new Error(
        `metadataFilter keys must match [A-Za-z0-9_-]+ (got "${key}").`,
      );
    }
    clauses.push(`AND json_extract(e.metadata, '$.${key}') = ?`);
    params.push(value);
  }
  return { clause: clauses.join(" "), params };
}

function recentEpisodes(
  db: DatabaseType,
  options: SearchOptions,
  limit: number,
): SearchHit[] {
  const filter = agentProjectFilter(options);
  const activeClause = activeKnowledgeClause(options.activeOnly);
  const sql = `
    SELECT e.id, e.agent_name, e.source, e.content, e.tags, e.supersedes, e.archived_by, e.user_id, e.run_id, e.metadata, e.mirrored_in_prose, e.entry_type, e.project_hash, e.created_at, 0 AS rank,
           (SELECT s.id FROM episodes s WHERE s.supersedes = e.id LIMIT 1) AS superseded_by
    FROM episodes e
    WHERE 1=1
    ${filter.clause}
    ${activeClause}
    ORDER BY e.id DESC
    LIMIT ?
  `;
  return db.prepare(sql).all(...filter.params, limit) as SearchHit[];
}

function lexicalSearch(
  db: DatabaseType,
  safeQuery: string,
  filter: { clause: string; params: (string | number)[] },
  activeOnly: boolean | undefined,
  limit: number,
): SearchHit[] {
  const activeClause = activeKnowledgeClause(activeOnly);
  const sql = `
    SELECT e.id, e.agent_name, e.source, e.content, e.tags, e.supersedes, e.archived_by, e.user_id, e.run_id, e.metadata, e.mirrored_in_prose, e.entry_type, e.project_hash, e.created_at, bm25(episodes_fts) AS rank,
           (SELECT s.id FROM episodes s WHERE s.supersedes = e.id LIMIT 1) AS superseded_by
    FROM episodes_fts
    JOIN episodes e ON e.id = episodes_fts.rowid
    WHERE episodes_fts MATCH ?
    ${filter.clause}
    ${activeClause}
    ORDER BY rank
    LIMIT ?
  `;
  return db.prepare(sql).all(safeQuery, ...filter.params, limit) as SearchHit[];
}

export function searchHistory(
  db: DatabaseType,
  query: string,
  options: SearchOptions = {},
): SearchHit[] {
  const limit = resolveEffectiveLimit(options, 50);
  const hybridEnabled = isHybridSearchEnabled(options.hybrid);
  const safeQuery = sanitizeFtsQuery(query);
  if (safeQuery.length === 0) {
    return options.fallbackRecent ? recentEpisodes(db, options, limit) : [];
  }

  const filter = agentProjectFilter(options);

  // Flag off: today's lexical path exactly (BM25 order, SQL LIMIT).
  // Threshold only filters; it never reorders.
  if (!hybridEnabled) {
    const hits = lexicalSearch(db, safeQuery, filter, options.activeOnly, limit);
    const kept =
      options.threshold === undefined
        ? hits
        : hits.filter((h) => passesThreshold(query, h, options.threshold, false));
    if (kept.length > 0 || !options.fallbackRecent) return kept;
    return recentEpisodes(db, options, limit);
  }

  // Flag on (local-only): lexical retrieve (over-fetch) → vector rerank →
  // dedup → threshold → top_k slice → recency fallback. Retrieval stays
  // lexical: hybrid only reorders what FTS found, so a zero-match query still
  // falls through to the honestly labeled recency filler. True zero-overlap
  // paraphrases (no shared token at all) are not retrieved — that needs a
  // full vector index, deferred; see the embeddings module note.
  const fetchLimit = Math.max(limit * 3, 50);
  const lexicalHits = lexicalSearch(db, safeQuery, filter, options.activeOnly, fetchLimit);
  const reranked = deduplicateHits(getSearchProvider(true).rerank(query, lexicalHits));
  const kept =
    options.threshold === undefined
      ? reranked
      : reranked.filter((h) => passesThreshold(query, h, options.threshold, true));
  const sliced = kept.slice(0, limit);
  if (sliced.length > 0 || !options.fallbackRecent) return sliced;

  return recentEpisodes(db, options, limit);
}

export function deleteEpisode(db: DatabaseType, id: number): boolean {
  const deleteTx = db.transaction((episodeId: number) => {
    db.prepare("UPDATE episodes SET supersedes = NULL WHERE supersedes = ?").run(episodeId);
    // Total deletion: archival coverage is the other reference kind pointing at
    // an episode. Without clearing it here, deleting a Consolidation Episode
    // that archived rows still reference trips the archived_by foreign key.
    db.prepare("UPDATE episodes SET archived_by = NULL WHERE archived_by = ?").run(episodeId);
    return db.prepare("DELETE FROM episodes WHERE id = ?").run(episodeId);
  });
  return deleteTx(id).changes > 0;
}

export function countEpisodes(db: DatabaseType, agentName?: string): number {
  if (agentName) {
    const row = db
      .prepare("SELECT COUNT(*) AS n FROM episodes WHERE agent_name = ?")
      .get(agentName) as { n: number };
    return row.n;
  }
  const row = db.prepare("SELECT COUNT(*) AS n FROM episodes").get() as {
    n: number;
  };
  return row.n;
}

/**
 * Count structured `memory` entries recorded since the agent's last
 * consolidation. Used to derive `needsConsolidation` from the source of
 * truth (the episodes store) rather than a prose-length proxy.
 * Scope Containment: only rows belonging to the given scope are counted — an
 * omitted project means the Global Scope (`__global__`, which also owns legacy
 * untagged rows), omitted user means local owner, omitted run means durable;
 * never "all rows".
 */
export function countMemorySinceLastConsolidation(
  db: DatabaseType,
  agentName: string,
  scope: MemoryScope = {},
): number {
  // Undefined never means wildcard: toScope coerces it to the Global Scope
  // sentinel so the verdict sees only rows this scope actually owns. User/run
  // follow the same rule via IS NULL (local owner / durable).
  const { clause: projectClause, params: projectParams } =
    scopedStrictClause(db, toScope(scope.project));
  const { clause: scopeClause, params: scopeParams } = scopeMatchClauses(scope);

  // Use the consolidation row's id as the tiebreaker: ids are monotonic, so
  // same-second consolidation/memory ordering is unambiguous.
  const last = db
    .prepare(
      `SELECT id FROM episodes WHERE agent_name = ? AND source = 'consolidation' ${projectClause} ${scopeClause} ORDER BY id DESC LIMIT 1`,
    )
    .get(agentName, ...projectParams, ...scopeParams) as { id: number } | undefined;

  if (last) {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM episodes WHERE agent_name = ? AND source = 'memory' AND id > ? ${projectClause} ${scopeClause}`,
      )
      .get(agentName, last.id, ...projectParams, ...scopeParams) as { n: number };
    return row.n;
  }

  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM episodes WHERE agent_name = ? AND source = 'memory' ${projectClause} ${scopeClause}`,
    )
    .get(agentName, ...projectParams, ...scopeParams) as { n: number };
  return row.n;
}

function shingles(text: string): Set<string> {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  const set = new Set<string>();
  for (let i = 0; i + 3 <= normalized.length; i++) {
    set.add(normalized.slice(i, i + 3));
  }
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * Count near-duplicate pairs among the agent's `memory` rows for a project.
 * Uses lexical token Jaccard overlap (no ML) to surface "same thing, different
 * words" redundancy so `needsConsolidation` can mean "there is real redundancy
 * to collapse", not just raw volume.
 */
export function countNearDuplicates(
  db: DatabaseType,
  agentName: string,
  scope: MemoryScope = {},
  recentLimit = 30,
): number {
  // Same containment rule as the row counter: toScope makes an omitted
  // project the Global Scope (untagged legacy rows included), omitted user is
  // local owner, omitted run is durable — never a wildcard over all scopes.
  // The bundled scope rides third so old (db, agent, project) call shapes
  // keep working positionally; user/run ride inside the bundle.
  const { clause: projectClause, params: projectParams } =
    scopedStrictClause(db, toScope(scope.project));
  const { clause: scopeClause, params: scopeParams } = scopeMatchClauses(scope);

  const rows = db
    .prepare(
      `SELECT content FROM episodes WHERE agent_name = ? AND source = 'memory' ${projectClause} ${scopeClause} ORDER BY id DESC LIMIT ?`,
    )
    .all(agentName, ...projectParams, ...scopeParams, recentLimit) as { content: string }[];

  const tokenSets = rows.map((r) => shingles(r.content));
  const redundant = new Set<number>();
  for (let i = 0; i < tokenSets.length; i++) {
    for (let j = i + 1; j < tokenSets.length; j++) {
      if (
        jaccard(tokenSets[i]!, tokenSets[j]!) >=
        NEAR_DUPLICATE_JACCARD_THRESHOLD
      ) {
        redundant.add(i);
        redundant.add(j);
      }
    }
  }
  return redundant.size;
}

export interface ConsolidationStatus {
  needsConsolidation: boolean;
  rowsSinceConsolidation: number;
  nearDuplicates: number;
}

/**
 * Single source of truth for "should this agent consolidate?". Derived from the
 * structured episode store — not from MEMORY.md prose length. A trigger fires on
 * either axis: enough new `memory` rows since the last consolidation episode, or
 * enough near-duplicate redundancy among recent rows. `project` scopes the verdict
 * per project; omitting it asks about the Global Scope (`__global__`, legacy
 * untagged rows included) so the signal matches exactly what a global
 * consolidation would consume — undefined never means "all rows". User/run
 * extend the same containment: omitted user is local owner, omitted run is
 * durable.
 */
export function consolidationStatus(
  db: DatabaseType,
  agentName: string,
  scope: MemoryScope = {},
): ConsolidationStatus {
  const rowsSinceConsolidation = countMemorySinceLastConsolidation(
    db,
    agentName,
    scope,
  );
  const nearDuplicates = countNearDuplicates(db, agentName, scope, 30);
  return {
    needsConsolidation:
      rowsSinceConsolidation >= CONSOLIDATION_TRIGGER_THRESHOLD ||
      nearDuplicates >= CONSOLIDATION_DEDUP_TRIGGER,
    rowsSinceConsolidation,
    nearDuplicates,
  };
}