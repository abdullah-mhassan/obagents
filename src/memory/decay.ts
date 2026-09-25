import type { DatabaseType } from "./db.js";
import { openDatabase } from "./db.js";
import { DEFAULT_TOOL_CALL_RETENTION_DAYS } from "../utils/constants.js";
import { rebuildJsonlFromDb } from "./rebuild.js";
import { toScope } from "./project-tag.js";
import { scopedStrictClause } from "./backfill.js";
import { scopeMatchClauses, type MemoryScope } from "./scope.js";

export interface PruneOptions {
  db?: DatabaseType;
  days?: number;
  dryRun?: boolean;
  /**
   * Optional scope filter (Scope Containment). When provided, only rows in
   * that scope are pruned: project coerces via toScope (omitted means the
   * Global Scope, which also owns legacy untagged rows), omitted user means
   * local owner, omitted run means durable. When omitted, prune is
   * agent-wide — the explicit-maintenance shape used by `memory prune`.
   * Consolidation always passes its own scope so one project's Consolidation
   * never consumes another scope's rows.
   */
  scope?: MemoryScope;
}

export interface PruneResult {
  prunedToolCalls: number;
  prunedSuperseded: number;
  totalPruned: number;
}

export async function pruneStaleEpisodes(
  agentName: string,
  options: PruneOptions = {},
): Promise<PruneResult> {
  const days = options.days ?? DEFAULT_TOOL_CALL_RETENTION_DAYS;
  const dryRun = options.dryRun ?? false;

  let ownsDb = false;
  let db: DatabaseType | undefined;

  try {
    ownsDb = !options.db;
    db = options.db ?? openDatabase({ agentName });
    const store = db;

    // Scoped prune: reuse the tag layer's project matcher and the shared
    // user/run matcher so prune filtering matches exactly what the archival
    // marker covers. Absent scope means agent-wide (explicit maintenance).
    // Bare columns serve the unaliased stale-tool-call query; `e.`-qualified
    // columns serve the aliased superseded query. Params are identical.
    let bareProjectClause = "";
    let aliasedProjectClause = "";
    let projectParams: string[] = [];
    let bareScopeClause = "";
    let aliasedScopeClause = "";
    let scopeParams: string[] = [];
    if (options.scope !== undefined) {
      // Ticket 03: dry-run paths must not trigger backfill writes. Scoped reads
      // use the strict hybrid/fast clause; the dry-run guard below skips all
      // mutations including opportunistic migration.
      const barePm = scopedStrictClause(store, toScope(options.scope.project));
      bareProjectClause = barePm.clause;
      const aliasedPm = scopedStrictClause(store, toScope(options.scope.project), "e");
      aliasedProjectClause = aliasedPm.clause;
      projectParams = barePm.params;
      const bareSm = scopeMatchClauses(options.scope);
      bareScopeClause = bareSm.clause;
      const aliasedSm = scopeMatchClauses(options.scope, "e");
      aliasedScopeClause = aliasedSm.clause;
      scopeParams = bareSm.params;
    }

    // 1. Identify stale tool-call episodes older than retention period
    const staleToolCalls = store
      .prepare(
        `SELECT id FROM episodes
         WHERE agent_name = ?
           AND source IN ('tool-call', 'action')
           AND created_at < datetime('now', '-' || ? || ' days')
           ${bareProjectClause} ${bareScopeClause}`,
      )
      .all(agentName, days, ...projectParams, ...scopeParams) as { id: number }[];

    // 2. Identify memory rows archived by a consolidation episode. The
    // `archived_by` column is written by `consolidateMemory` itself, so only
    // rows actually covered by a consolidation are pruned — never rows that
    // happen to be followed by an unrelated consolidation.
    const supersededEpisodes = store
      .prepare(
        `SELECT e.id FROM episodes e
         WHERE e.agent_name = ?
           AND e.source NOT IN ('consolidation', 'skill')
           AND e.archived_by IS NOT NULL
           ${aliasedProjectClause} ${aliasedScopeClause}`,
      )
      .all(agentName, ...projectParams, ...scopeParams) as { id: number }[];

    const prunedToolCalls = staleToolCalls.length;
    const prunedSuperseded = supersededEpisodes.length;
    const totalPruned = prunedToolCalls + prunedSuperseded;

    if (!dryRun && totalPruned > 0) {
      const idsToDelete = [
        ...staleToolCalls.map((r) => r.id),
        ...supersededEpisodes.map((r) => r.id),
      ];

      const deleteTx = store.transaction((ids: number[]) => {
        const clearFkStmt = store.prepare("UPDATE episodes SET supersedes = NULL WHERE supersedes = ?");
        const clearArchivedStmt = store.prepare("UPDATE episodes SET archived_by = NULL WHERE archived_by = ?");
        const stmt = store.prepare("DELETE FROM episodes WHERE id = ?");
        for (const id of ids) {
          clearFkStmt.run(id);
          clearArchivedStmt.run(id);
          stmt.run(id);
        }
      });

      deleteTx(idsToDelete);

      // Keep episodes.jsonl mirror in sync if not in-memory DB
      if (store.name !== ":memory:" && store.name !== "") {
        await rebuildJsonlFromDb(agentName, { db: store });
      }
    }

    return {
      prunedToolCalls,
      prunedSuperseded,
      totalPruned,
    };
  } finally {
    if (ownsDb) {
      db?.close();
    }
  }
}
