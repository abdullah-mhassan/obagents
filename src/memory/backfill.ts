/**
 * Chunked, resumable typed-scope backfill (Ticket 03).
 *
 * Populates the nullable `entry_type` / `project_hash` columns that v6 added
 * as NULL (unbackfilled third state, distinct from the Global Scope concrete
 * `__global__` hash). Every decode rides the single shared
 * `decodeProjectTag` path (first-comma split; NULL/empty → NULLs; non-path
 * scopes hash via the same normalization), so backfilled rows agree with the
 * addEpisode dual-write and rebuild-from-mirror recompute by construction.
 *
 * Progress is a persisted ordered-by-id cursor plus a completion flag in the
 * `memory_meta` table (seeded by v6), so large Vaults migrate safely across
 * restarts. Batches are bounded (~1000 per transaction, ORDER BY id ASC);
 * the cursor persists per batch, making interruption safe to resume.
 * Completion probing stays cheap: a partial index over unbackfilled ids plus
 * a cached in-process verdict — never a per-query full scan.
 *
 * Scoped reads take the indexed fast path where backfilled
 * (`project_hash = ?`, servable from the
 * `(agent_name, project_hash, source/type, id)` contract indexes) and the
 * legacy tag disjunction where not. Strict reads (counts, prune, archival)
 * go pure-hash once complete; search/tree surfaces intentionally keep the
 * hybrid `(hash OR legacy)` shape in all states so Global Scope ownership
 * and neutral-row visibility stay exact (a pure-hash fast path would strand
 * NULL-hash untagged/neutral rows and global/non-path skill rows whose
 * concrete hash can never equal the requested scope).
 */

import type { DatabaseType } from "./db.js";
import {
  decodeProjectTag,
  projectHashForScope,
  projectMatchClause,
  GLOBAL_PROJECT_HASH,
} from "./project-tag.js";
import { GLOBAL_PROJECT_TAG } from "../utils/constants.js";
import {
  TYPED_SCOPE_BACKFILL_CURSOR_KEY,
  TYPED_SCOPE_BACKFILL_COMPLETE_KEY,
} from "./schema.js";

/** Default batch size for explicit migration (~1000 per transaction). */
export const BACKFILL_BATCH_SIZE = 1000;
/** Bounded opportunistic batch kicked inside write paths (never a full migration). */
export const OPPORTUNISTIC_BACKFILL_BATCH_SIZE = 100;

/**
 * Cached completion verdicts, keyed by database handle. Each entry carries
 * the `PRAGMA data_version` it was taken at: the version bumps on every
 * write transaction — including out-of-band ones from other connections,
 * processes, or older binaries — so a stale `true` can never strand fresh
 * unbackfilled rows behind the pure-hash fast path. Steady state still
 * probes zero times (no writes ⇒ version stable ⇒ cache hit).
 */
const completeCache = new WeakMap<DatabaseType, { complete: boolean; dataVersion: number | null }>();
/** Re-entrancy guard for opportunistic kicks (better-sqlite3 is synchronous). */
let kickInProgress = false;

/**
 * Monotonic write counter for cache invalidation. Null when the pragma is
 * unreadable (ancient SQLite); callers then fall back to caching `true` only.
 */
function readDataVersion(db: DatabaseType): number | null {
  try {
    const v = db.pragma("data_version", { simple: true }) as unknown;
    return typeof v === "number" ? v : null;
  } catch {
    return null;
  }
}

export interface BackfillBatchResult {
  /** Rows visited in this batch (bounded by batchSize). */
  processed: number;
  /** Rows actually updated (decoded values differed). */
  updated: number;
  /** Persisted cursor after this batch (max id visited). */
  cursor: number;
  /** Whether no unbackfilled rows remain. */
  complete: boolean;
}

function readMeta(db: DatabaseType, key: string): string | null {
  try {
    const row = db
      .prepare("SELECT value FROM memory_meta WHERE key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

function writeMeta(db: DatabaseType, key: string, value: string): void {
  db.prepare(
    "INSERT INTO memory_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

/** Resumable cursor: max episode id already visited (0 when never run). */
export function getBackfillCursor(db: DatabaseType): number {
  const raw = readMeta(db, TYPED_SCOPE_BACKFILL_CURSOR_KEY);
  const n = raw == null ? 0 : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * Cheap completion probe: partial index over unbackfilled ids plus the cached
 * verdict. Unbackfilled means a row that carries tags but no decoded entry
 * type — legacy untagged rows (tags NULL/'') decode to NULLs by design and
 * are already in their final state, so they never block completion. Bare-type
 * rows (e.g. `skill`) carry a concrete entry type after backfill with a
 * legitimately NULL project hash, so only `entry_type IS NULL` gates.
 */
function probeUnbackfilledExists(db: DatabaseType): boolean {
  try {
    const row = db
      .prepare(
        "SELECT 1 AS one FROM episodes WHERE entry_type IS NULL AND tags IS NOT NULL AND tags != '' LIMIT 1",
      )
      .get() as { one: number } | undefined;
    return row !== undefined;
  } catch {
    // Missing columns/table (pre-v6 handle): treat as incomplete so reads
    // stay on the legacy disjunction.
    return true;
  }
}

/**
 * Shared remaining-work COUNT (tags-bearing rows with NULL entry type).
 * Single shape for the dry-run preview, the post-transaction recompute, and
 * the empty-batch branch. Rare-path cost is fine; dry-run callers stay
 * read-only (no `memory_meta` writes). Returns -1 when the count query
 * itself fails (missing table/columns on a pre-migration handle): unknown,
 * never "none" — callers treat any nonzero value as incomplete so the count
 * can never contradict the probe with a false "complete".
 */
function countRemainingUnbackfilled(db: DatabaseType): number {
  try {
    const row = db
      .prepare(
        "SELECT COUNT(*) AS n FROM episodes WHERE entry_type IS NULL AND tags IS NOT NULL AND tags != ''",
      )
      .get() as { n: number };
    return row.n;
  } catch {
    // Count failure stays unknown (-1), never 0: a 0 without a successful
    // count would let dry-run report complete:true alongside an
    // unconfirmed probe.
    return -1;
  }
}

/**
 * Shared hybrid-clause builder for the `AND ((hashCol = ?) OR (condition))`
 * shape. The AND-strip lives here exactly once; both strict
 * (legacy without neutral widening) and neutral (full legacy disjunction)
 * ride it so the hash equality arm stays index-servable while the legacy arm
 * keeps mixed-state reads exact.
 */
function buildHybridClause(
  hashCol: string,
  hash: string,
  legacy: { clause: string; params: string[] },
): { clause: string; params: string[] } {
  const condition = legacy.clause.replace(/^AND\s+/, "");
  return {
    clause: `AND ((${hashCol} = ?) OR (${condition}))`,
    params: [hash, ...legacy.params],
  };
}

/**
 * Whether the typed-scope backfill is complete for this database. A cached
 * verdict is reused only while `PRAGMA data_version` is unchanged since it
 * was taken, so out-of-band unbackfilled rows (older binaries, another
 * process, direct SQL on a second handle) invalidate the cache instead of
 * stranding behind a stale `true`. Without a readable version only `true` is
 * cached (writes through this binary are dual-written). The persisted
 * `memory_meta` flag is informational (written only by
 * runBackfillBatch/migrateNow); the probe is authoritative. No writes here
 * keeps dry-run paths mutation-free.
 *
 * Callers with uncached-false semantics stay correct: `scopedStrictClause`
 * re-probes per query while incomplete (one partial-index probe) and goes
 * pure-hash once cached-true; the opportunistic-kick guard returns early
 * only when complete and otherwise runs a bounded batch; prune dry-run paths
 * only read (probe + COUNT), never write.
 */
export function isBackfillComplete(db: DatabaseType): boolean {
  const dv = readDataVersion(db);
  const cached = completeCache.get(db);
  if (cached !== undefined && (dv === null ? cached.complete : cached.dataVersion === dv)) {
    return cached.complete;
  }
  const complete = !probeUnbackfilledExists(db);
  if (dv !== null || complete) {
    completeCache.set(db, { complete, dataVersion: dv });
  }
  return complete;
}

/** For tests that hand-craft unbackfilled rows on a reused handle. */
export function resetBackfillCache(db: DatabaseType): void {
  completeCache.delete(db);
}

export interface BackfillBatchOptions {
  batchSize?: number;
  /**
   * Preview only: count remaining unbackfilled rows without mutating episodes
   * or `memory_meta` (Hard Dry-Run Guarantee).
   */
  dryRun?: boolean;
}

export interface BackfillPreview {
  processed: number;
  updated: number;
  cursor: number;
  complete: boolean;
  /** Unbackfilled rows remaining; -1 means unknown (the count query failed). */
  remaining: number;
}

/**
 * Run one bounded backfill batch: visit up to `batchSize` rows with
 * `id > cursor` ORDER BY id ASC, decode each tag through the shared path,
 * and persist differing columns plus the advanced cursor atomically.
 * Interrupt-safe: the cursor persists per batch, so a crash resumes after
 * the last committed batch.
 */
export function runBackfillBatch(
  db: DatabaseType,
  options: BackfillBatchOptions = {},
): BackfillPreview {
  const batchSize = options.batchSize ?? BACKFILL_BATCH_SIZE;
  if (options.dryRun === true) {
    const cursor = getBackfillCursor(db);
    const remaining = countRemainingUnbackfilled(db);
    return { processed: 0, updated: 0, cursor, complete: remaining === 0, remaining };
  }

  const cursor = getBackfillCursor(db);
  let rows: { id: number; tags: string | null; entry_type: string | null; project_hash: string | null }[];
  try {
    rows = db
      .prepare(
        "SELECT id, tags, entry_type, project_hash FROM episodes WHERE id > ? ORDER BY id ASC LIMIT ?",
      )
      .all(cursor, batchSize) as typeof rows;
  } catch {
    // Unreadable batch query (pre-migration handle): incomplete, with an
    // unknown remainder — never a false "0 remaining" alongside complete:false.
    return { processed: 0, updated: 0, cursor, complete: false, remaining: -1 };
  }
  if (rows.length === 0) {
    // Version-before-probe (conservative invalidation, like
    // isBackfillComplete): capture the version first so a row inserted
    // between probe and version-read invalidates instead of stranding
    // behind a stale complete:true.
    const dvBefore = readDataVersion(db);
    const complete = !probeUnbackfilledExists(db);
    if (complete) {
      try {
        writeMeta(db, TYPED_SCOPE_BACKFILL_COMPLETE_KEY, "1");
      } catch {
        // Best-effort.
      }
      completeCache.set(db, { complete: true, dataVersion: dvBefore });
    } else {
      completeCache.delete(db);
    }
    const remaining = complete ? 0 : countRemainingUnbackfilled(db);
    return { processed: 0, updated: 0, cursor, complete, remaining };
  }

  let updated = 0;
  const newCursor = rows[rows.length - 1]!.id;
  const tx = db.transaction(() => {
    const update = db.prepare("UPDATE episodes SET entry_type = ?, project_hash = ? WHERE id = ?");
    for (const row of rows) {
      const decoded = decodeProjectTag(row.tags);
      const entryType = decoded.type;
      const projectHash = decoded.scope === null || decoded.scope === undefined ? null : projectHashForScope(decoded.scope);
      if (row.entry_type !== entryType || row.project_hash !== projectHash) {
        update.run(entryType, projectHash, row.id);
        updated += 1;
      }
    }
    writeMeta(db, TYPED_SCOPE_BACKFILL_CURSOR_KEY, String(newCursor));
    if (!probeUnbackfilledExists(db)) {
      writeMeta(db, TYPED_SCOPE_BACKFILL_COMPLETE_KEY, "1");
    }
  });
  tx();

  // Version-before-probe: same conservative invalidation as the
  // empty-batch branch above (see isBackfillComplete).
  const dvBefore = readDataVersion(db);
  const complete = !probeUnbackfilledExists(db);
  if (complete) {
    completeCache.set(db, { complete: true, dataVersion: dvBefore });
  } else {
    completeCache.delete(db);
  }
  const remaining = complete ? 0 : countRemainingUnbackfilled(db);
  return { processed: rows.length, updated, cursor: newCursor, complete, remaining };
}

/**
 * Best-effort opportunistic kick: one small bounded batch, never a full
 * migration inside a write. Guards re-entrancy, swallows errors (the write
 * that triggered it must never fail because migration did), and returns
 * immediately when the cached verdict is already complete. In-memory
 * databases behave identically (same meta tables, same cursor).
 */
export function kickOpportunisticBackfill(db: DatabaseType): void {
  if (kickInProgress) return;
  try {
    if (isBackfillComplete(db)) return;
  } catch {
    return;
  }
  kickInProgress = true;
  try {
    runBackfillBatch(db, { batchSize: OPPORTUNISTIC_BACKFILL_BATCH_SIZE });
  } catch {
    // Best-effort by design.
  } finally {
    kickInProgress = false;
  }
}

export interface MigrateNowResult {
  batches: number;
  processed: number;
  updated: number;
  complete: boolean;
  remaining: number;
}

/**
 * Explicit migration driver behind `memory migrate-now`: loop bounded batches
 * until no unbackfilled rows remain. `dryRun` previews the remaining count
 * with zero mutations (no episode writes, no `memory_meta` writes).
 */
export function migrateNow(
  db: DatabaseType,
  options: { batchSize?: number; dryRun?: boolean } = {},
): MigrateNowResult {
  if (options.dryRun === true) {
    const preview = runBackfillBatch(db, { batchSize: options.batchSize, dryRun: true });
    return { batches: 0, processed: 0, updated: 0, complete: preview.complete, remaining: preview.remaining };
  }
  // A stale `true` cached on this handle (e.g. rows nulled out-of-band in
  // tests) must not short-circuit an explicit migration: drop it and let the
  // cursor scan decide.
  completeCache.delete(db);
  const batchSize = options.batchSize ?? BACKFILL_BATCH_SIZE;
  let batches = 0;
  let processed = 0;
  let updated = 0;
  for (;;) {
    const r = runBackfillBatch(db, { batchSize });
    batches += 1;
    processed += r.processed;
    updated += r.updated;
    if (r.complete) return { batches, processed, updated, complete: true, remaining: 0 };
    if (r.processed === 0) return { batches, processed, updated, complete: r.complete, remaining: r.remaining };
    if (batches > 100000) return { batches, processed, updated, complete: false, remaining: r.remaining };
  }
}

export interface ScopedClause {
  clause: string;
  params: string[];
}

/**
 * Strict scoped reads (counts, prune, archival marker): Scope Containment
 * with no neutral widening. Where backfilled (cached complete), the filter is
 * pure `project_hash = ?` (plus the permanent untagged fallback for Global
 * Scope), servable from the contract indexes. Where not, the hybrid
 * `(hash OR legacy tag disjunction)` keeps Active Knowledge exact: migrated
 * rows match by hash, unmigrated rows by tags, no stranded rows, no
 * cross-project leakage.
 */
export function scopedStrictClause(
  db: DatabaseType,
  scopeProject: string,
  columnPrefix = "",
): ScopedClause {
  const hashCol = columnPrefix ? `${columnPrefix}.project_hash` : "project_hash";
  const tagsCol = columnPrefix ? `${columnPrefix}.tags` : "tags";
  const hash = projectHashForScope(scopeProject);
  if (isBackfillComplete(db)) {
    if (scopeProject === GLOBAL_PROJECT_TAG) {
      return {
        clause: `AND (${hashCol} = ? OR (${hashCol} IS NULL AND (${tagsCol} IS NULL OR ${tagsCol} = '')))`,
        params: [GLOBAL_PROJECT_HASH],
      };
    }
    return { clause: `AND ${hashCol} = ?`, params: [hash] };
  }
  const legacy = projectMatchClause(scopeProject, columnPrefix, false);
  return buildHybridClause(hashCol, hash, legacy);
}

/**
 * Search/tree scoped reads (`includeNeutral`): Global Scope ownership plus
 * neutral-row visibility (skills, untagged memory) stay exact. The hybrid
 * `(hash OR full legacy disjunction)` preserves byte-identical legacy results
 * on consistent databases (hash agreement implies the legacy arm already
 * matches), while backfilled project rows gain the indexed equality arm.
 *
 * Intentionally stays hybrid in all states (no completion probe, no `db`
 * param): a pure-hash fast path when complete would strand rows that stay
 * NULL by design and rows whose concrete hash can never equal the requested
 * scope's hash. Untagged legacy memory (`tags` NULL/'') decodes to NULL
 * columns yet must surface in every project's search/tree (neutral widening);
 * bare-type skills (`skill`) carry a concrete entry type with a legitimately
 * NULL project hash; global-tagged memory (`milestone,__global__`) carries
 * the `__global__` hash yet the neutral disjuncts surface it in every
 * project's search; non-path skill scopes (`skill,myskill`) carry a concrete
 * foreign hash yet are neutral-visible everywhere. The hash equality arm
 * present keeps the indexed servable shape; the legacy arm is required for
 * NULL-hash untagged/neutral rows, so search/tree never consult completion.
 */
export function scopedNeutralClause(scopeProject: string, columnPrefix = ""): ScopedClause {
  const hashCol = columnPrefix ? `${columnPrefix}.project_hash` : "project_hash";
  const hash = projectHashForScope(scopeProject);
  const legacy = projectMatchClause(scopeProject, columnPrefix, true);
  return buildHybridClause(hashCol, hash, legacy);
}
