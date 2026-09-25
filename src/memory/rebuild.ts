import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseType } from "./db.js";
import { openDatabase, getDbPath } from "./db.js";
import type { Episode } from "./schema.js";
import { decodeProjectTag, projectHashForScope } from "./project-tag.js";
import { getJsonlPath, enqueueJsonlJob } from "./jsonl.js";
import { logger } from "../utils/logger.js";

export interface RebuildJsonlOptions {
  db?: DatabaseType;
}

export interface RebuildDbOptions {
  dbPath?: string;
  inMemory?: boolean;
  /** Explicit consent to discard live Episodes newer than the mirror. */
  force?: boolean;
}

/**
 * Re-writes `episodes.jsonl` from SQLite DB to ensure 100% parity. The read
 * and rewrite run as one job on the per-file mirror queue, so pending appends
 * land first and later appends resume only after the rewrite completes.
 */
export async function rebuildJsonlFromDb(
  agentName: string,
  options: RebuildJsonlOptions = {},
): Promise<number> {
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase({ agentName });

  try {
    return await enqueueJsonlJob(agentName, async () => {
      const episodes = db
        .prepare("SELECT * FROM episodes WHERE agent_name = ? ORDER BY id ASC")
        .all(agentName) as Episode[];

      const jsonlPath = getJsonlPath(agentName);
      mkdirSync(dirname(jsonlPath), { recursive: true });

      const content = episodes.map((ep) => JSON.stringify(ep)).join("\n") + (episodes.length > 0 ? "\n" : "");
      writeFileSync(jsonlPath, content, "utf8");

      return episodes.length;
    });
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}

/**
 * Re-creates SQLite DB from `episodes.jsonl`. The mirror is best-effort, so a
 * rebuild only restores what the mirror holds — when the existing DB contains
 * newer episodes than the JSONL (i.e. the mirror lagged or dropped appends),
 * fail loud instead of silently discarding data unless `force` is set.
 *
 * Recovery guarantee (honest form): this restores the Episodes the mirror
 * holds, with their archival links intact. It cannot recover pruned history —
 * pruning rewrites the mirror from the DB, so pruned Episodes are gone from
 * both stores. Use it for crash/corruption recovery, not as an archive.
 *
 * Malformed mirror lines are never silently skipped: they are quarantined to
 * `<mirror>.quarantine` next to the mirror and reported via a warning log.
 * The numeric return stays the count of restored Episodes.
 */
export function rebuildDbFromJsonl(
  agentName: string,
  options: RebuildDbOptions = {},
): number {
  const jsonlPath = getJsonlPath(agentName);
  const episodes: Episode[] = [];
  const quarantined: string[] = [];

  if (existsSync(jsonlPath)) {
    const fileContent = readFileSync(jsonlPath, "utf8");
    const lines = fileContent.split("\n").filter((l) => l.trim().length > 0);
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as Episode;
        if (parsed && typeof parsed.id === "number") {
          episodes.push(parsed);
        } else {
          quarantined.push(line);
        }
      } catch {
        quarantined.push(line);
      }
    }
  }

  if (quarantined.length > 0) {
    const sidecar = `${jsonlPath}.quarantine`;
    try {
      mkdirSync(dirname(sidecar), { recursive: true });
      writeFileSync(sidecar, quarantined.join("\n") + "\n", "utf8");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.warning(`rebuild-db: failed to write quarantine sidecar for agent "${agentName}": ${msg}`);
    }
    logger.warning(
      `rebuild-db: quarantined ${quarantined.length} malformed line(s) to ${sidecar}; restored ${episodes.length} episode(s).`,
    );
  }

  const dbPath = options.dbPath ?? (options.inMemory ? ":memory:" : getDbPath(agentName));

  // Parity guard: if the live DB has newer rows than the mirror, restoring
  // from JSONL would drop them. Fail loud unless `force` explicitly consents
  // to the destruction. The check only inspects the live store, so it opens
  // read-only: a verification pass must never write (WAL sidecars,
  // schema/migration side effects) to the database it is merely reading.
  if (!options.inMemory && existsSync(dbPath)) {
    const live = openDatabase({ agentName, path: dbPath, inMemory: false, readonly: true });
    try {
      let maxLive: { m: number | null };
      try {
        maxLive = live
          .prepare("SELECT MAX(id) AS m FROM episodes")
          .get() as { m: number | null };
      } catch {
        // Corrupt or missing table is exactly the case rebuild exists to
        // recover: treat the live store as empty and restore the mirror.
        maxLive = { m: null };
      }
      const maxMirror = episodes.reduce((max, ep) => Math.max(max, ep.id), 0);
      if (maxLive.m !== null && maxLive.m > maxMirror) {
        if (!options.force) {
          throw new Error(
            `rebuild-db: episodes.jsonl is behind state.db (max id ${maxMirror} vs ${maxLive.m}). ` +
              `Refusing to destroy the newer Episodes. Run "obagents memory rebuild-jsonl ${agentName}" first if the DB is the source of truth, or pass --force to discard them.`,
          );
        }
        logger.warning(
          `rebuild-db: episodes.jsonl is behind state.db (max id ${maxMirror} vs ${maxLive.m}). ` +
            `--force set: Episodes newer than the mirror will be lost.`,
        );
      }
    } finally {
      live.close();
    }
  }

  const db = openDatabase({ agentName, path: dbPath, inMemory: options.inMemory });

  try {
    const rebuildTx = db.transaction((list: Episode[]) => {
      // Clear self-referential links first: with `foreign_keys = ON`, a bare
      // `DELETE FROM episodes` trips the supersedes/archived_by FKs and fails
      // the whole rebuild on any linked database.
      db.prepare("UPDATE episodes SET supersedes = NULL, archived_by = NULL").run();
      db.prepare("DELETE FROM episodes").run();

      // Pass one: insert every Episode with its self-referential links NULL.
      // `archived_by` points forward at a higher consolidation id, so a
      // single id-ordered pass trips the FK and rolls the whole rebuild back
      // to zero rows.
      const insertStmt = db.prepare(
        `INSERT INTO episodes (id, agent_name, source, content, tags, supersedes, archived_by, user_id, run_id, metadata, mirrored_in_prose, created_at, entry_type, project_hash)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const ep of list) {
        // Typed-scope restore (Ticket 02): recompute the derived columns from
        // the mirror's legacy tag through the shared decode path — never trust
        // entry_type/project_hash carried on the line itself (pre-v6 lines lack
        // them and mirrored values may be stale). NULL/empty tags decode to
        // NULL columns (unbackfilled third state, same as the write path).
        // Non-path scopes (e.g. skill tags) hash through path normalization
        // exactly as the write-path dual-write does, so columns and tags agree
        // by construction; neutral-shape handling belongs to the backfill.
        const decoded = decodeProjectTag(ep.tags ?? null);
        const entryType = decoded.type;
        const projectHash = decoded.scope == null ? null : projectHashForScope(decoded.scope);
        insertStmt.run(
          ep.id,
          agentName,
          ep.source,
          ep.content,
          ep.tags ?? null,
          (ep as Partial<Episode>).user_id ?? null,
          (ep as Partial<Episode>).run_id ?? null,
          (ep as Partial<Episode>).metadata ?? null,
          (ep as Partial<Episode>).mirrored_in_prose ?? null,
          ep.created_at,
          entryType,
          projectHash,
        );
      }

      // Pass two: re-apply the links now that every target Episode exists. A
      // link whose target is absent from the mirror (pruned-then-mirrored
      // skew, hand edits) lands as NULL instead of failing the whole
      // recovery: the surviving Episode is kept as Active Knowledge rather
      // than lost to one dangling reference.
      const present = new Set(list.map((ep) => ep.id));
      const linkStmt = db.prepare("UPDATE episodes SET supersedes = ?, archived_by = ? WHERE id = ?");
      for (const ep of list) {
        const supersedes = ep.supersedes != null && present.has(ep.supersedes) ? ep.supersedes : null;
        const archivedBy = ep.archived_by != null && present.has(ep.archived_by) ? ep.archived_by : null;
        if (supersedes !== null || archivedBy !== null) {
          linkStmt.run(supersedes, archivedBy, ep.id);
        }
      }
    });

    rebuildTx(episodes);
    return episodes.length;
  } finally {
    db.close();
  }
}
