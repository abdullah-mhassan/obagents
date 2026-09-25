export const DB_FILE_NAME = "state.db";

/**
 * Prose-mirror flag (Ticket 06): 1=mirrored in MEMORY.md, 0=unmirrored
 * (mirror skipped), NULL=unknown (pre-v5 rows). NULL stays visible under
 * unmirroredOnly — never silently hidden.
 */
export type MirroredInProse = 0 | 1 | null;
export const MIRRORED_IN_PROSE = 1 as const;
export const UNMIRRORED_IN_PROSE = 0 as const;

export interface Episode {
  id: number;
  agent_name: string;
  source: string;
  content: string;
  tags: string | null;
  supersedes: number | null;
  /** Set on archived rows to the consolidation episode that covers them. */
  archived_by: number | null;
  /** Nullable user dimension: NULL means local owner (Ticket 01). */
  user_id: string | null;
  /** Nullable run dimension: NULL means durable, not session-ephemeral. */
  run_id: string | null;
  /** Freeform metadata (JSON text or opaque string), NULL when absent. */
  metadata: string | null;
  /** See MirroredInProse: 1=mirrored, 0=unmirrored, NULL=unknown pre-v5. */
  mirrored_in_prose: MirroredInProse;
  /**
   * Typed scope (Ticket 02): NULL means unbackfilled (third state, distinct
   * from Global Scope). Always written beside the legacy `tags` compound.
   */
  entry_type: string | null;
  /**
   * Project hash (Ticket 02): NULL means unbackfilled; Global Scope rows
   * carry the concrete `__global__` sentinel hash, never NULL.
   */
  project_hash: string | null;
  created_at: string;
}

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_name TEXT NOT NULL,
  source TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT,
  supersedes INTEGER REFERENCES episodes(id),
  archived_by INTEGER REFERENCES episodes(id),
  user_id TEXT,
  run_id TEXT,
  metadata TEXT,
  mirrored_in_prose INTEGER,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_episodes_agent_name ON episodes (agent_name);
CREATE INDEX IF NOT EXISTS idx_episodes_agent_source ON episodes (agent_name, source);

CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
  agent_name UNINDEXED,
  content,
  tags,
  content='episodes',
  content_rowid='id'
);

CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
  INSERT INTO episodes_fts(rowid, agent_name, content, tags)
  VALUES (new.id, new.agent_name, new.content, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, agent_name, content, tags)
  VALUES('delete', old.id, old.agent_name, old.content, old.tags);
END;

CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE OF content, tags, agent_name ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, agent_name, content, tags)
  VALUES('delete', old.id, old.agent_name, old.content, old.tags);
  INSERT INTO episodes_fts(rowid, agent_name, content, tags)
  VALUES (new.id, new.agent_name, new.content, new.tags);
END;
`;

import type { Database as DatabaseType } from "better-sqlite3";
import { normalizeScope } from "./project-tag.js";

/**
 * Backfill bookkeeping keys (Ticket 02 seeds, Ticket 03 consumes) in the
 * `memory_meta` table: a resumable ordered-by-id cursor plus a completion
 * flag, so large Vaults can migrate across restarts.
 */
export const TYPED_SCOPE_BACKFILL_CURSOR_KEY = "typed_scope_backfill_cursor";
export const TYPED_SCOPE_BACKFILL_COMPLETE_KEY = "typed_scope_backfill_complete";

/**
 * Version-gated migrations. `user_version` records the schema revision so
 * future format drift is detectable instead of relying on idempotent ALTERs.
 */
const MIGRATIONS: Array<(db: DatabaseType) => void> = [
  (db) => {
    // v1: add `supersedes` (existing installs before structured memory).
    const cols = db.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
    if (cols.length > 0 && !cols.some((c) => c.name === "supersedes")) {
      db.exec("ALTER TABLE episodes ADD COLUMN supersedes INTEGER REFERENCES episodes(id)");
    }
  },
  (db) => {
    // v2: add `archived_by` so consolidation can mark the rows it covers.
    const cols = db.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
    if (cols.length > 0 && !cols.some((c) => c.name === "archived_by")) {
      db.exec("ALTER TABLE episodes ADD COLUMN archived_by INTEGER REFERENCES episodes(id)");
    }
  },
  (db) => {
    // v3: canonicalize raw-path Project Tag segments. Pre-canonicalization
    // writes stored resolved-but-unnormalized paths, so one directory reached
    // via a symlink alias, a separator style, or platform casing split into
    // multiple memory scopes. Rewrite conservatively: only comma-separated
    // segments that syntactically look like absolute paths go through the
    // normalizeScope choke point (dead paths fall back to plain resolution
    // inside it); every other segment — skill names, arbitrary CLI labels,
    // entry types, and the `__global__` sentinel — passes through verbatim.
    //
    // Comma safety (round 2): only the FIRST comma is structural (the
    // `<type>,<scope>` boundary). Splitting on every comma fragmented
    // legitimate scopes whose absolute path contains a comma (`/data/a,b`),
    // and a resolvable fragment then got rewritten into a corrupted scope.
    // The entire post-first-comma remainder is therefore treated as one scope
    // candidate and normalized only when it looks like an absolute path AND
    // contains no further comma — anything else passes through verbatim, so
    // rows already canonical (or deliberately untouched) stay byte-identical:
    // the migration is a fixed point for every row shape.
    //
    // A row is rewritten only when the joined value actually differs; the
    // UPDATE fires the episodes_au FTS trigger so the mirror stays in sync.
    // Idempotent twice over: the version gate runs it once per database, and
    // normalization of already-canonical input is a fixed point anyway.
    const looksLikeAbsolutePath = (segment: string): boolean =>
      segment.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(segment);
    const rows = db
      .prepare("SELECT id, tags FROM episodes WHERE tags IS NOT NULL AND tags != ''")
      .all() as { id: number; tags: string }[];
    const update = db.prepare("UPDATE episodes SET tags = ? WHERE id = ?");
    for (const row of rows) {
      const firstComma = row.tags.indexOf(",");
      if (firstComma === -1) continue;
      const type = row.tags.slice(0, firstComma);
      const scopeCandidate = row.tags.slice(firstComma + 1);
      if (!looksLikeAbsolutePath(scopeCandidate) || scopeCandidate.includes(",")) continue;
      const canonical = normalizeScope(scopeCandidate);
      if (canonical !== scopeCandidate) update.run(`${type},${canonical}`, row.id);
    }
  },
  (db) => {
    // v4 (Ticket 01): nullable user/run/metadata dimensions (expand-contract).
    // NULL means local owner / durable / absent, so legacy rows without values
    // stay owned by Global Scope / local owner and old INSERT shapes without
    // the new columns keep working (they land as NULL).
    const cols = db.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
    if (cols.length > 0) {
      if (!cols.some((c) => c.name === "user_id")) {
        db.exec("ALTER TABLE episodes ADD COLUMN user_id TEXT");
      }
      if (!cols.some((c) => c.name === "run_id")) {
        db.exec("ALTER TABLE episodes ADD COLUMN run_id TEXT");
      }
      if (!cols.some((c) => c.name === "metadata")) {
        db.exec("ALTER TABLE episodes ADD COLUMN metadata TEXT");
      }
    }
  },
  (db) => {
    // v5 (Ticket 06): nullable mirrored_in_prose flag (expand-contract).
    // 1=mirrored in MEMORY.md, 0=unmirrored (skipped/char-limit), NULL=unknown
    // (pre-v5 rows). Old rows stay NULL so they remain visible under
    // unmirroredOnly — never silently hidden.
    const cols = db.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
    if (cols.length > 0 && !cols.some((c) => c.name === "mirrored_in_prose")) {
      db.exec("ALTER TABLE episodes ADD COLUMN mirrored_in_prose INTEGER");
    }
  },
  (db) => {
    // v6 (Ticket 02): nullable entry_type + project_hash typed-scope columns
    // (expand-contract, DDL only, O(1)). NULL means unbackfilled — a third
    // state that never takes a default — while Global Scope rows carry the
    // concrete `__global__` sentinel hash, so "global" and "not yet migrated"
    // never collide. Legacy rows stay NULL for the ticket-03 chunked
    // backfill; old INSERT shapes without the new columns keep working (they
    // land as NULL). The memory_meta table seeds the resumable backfill
    // cursor and completion flag that ticket 03 consumes. Purely additive:
    // no renames, drops, or trigger changes, so older binaries keep opening
    // newer databases (their shorter migration loop skips cleanly).
    const cols = db.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
    if (cols.length > 0) {
      if (!cols.some((c) => c.name === "entry_type")) {
        db.exec("ALTER TABLE episodes ADD COLUMN entry_type TEXT");
      }
      if (!cols.some((c) => c.name === "project_hash")) {
        db.exec("ALTER TABLE episodes ADD COLUMN project_hash TEXT");
      }
    }
    db.exec("CREATE TABLE IF NOT EXISTS memory_meta(key TEXT PRIMARY KEY, value TEXT)");
    const seed = db.prepare("INSERT OR IGNORE INTO memory_meta(key, value) VALUES (?, ?)");
    seed.run(TYPED_SCOPE_BACKFILL_CURSOR_KEY, "0");
    seed.run(TYPED_SCOPE_BACKFILL_COMPLETE_KEY, "0");
  },
];

export function executeSchema(db: DatabaseType): void {
  narrowUpdateTrigger(db);
  db.exec(SCHEMA_SQL);
  backfillFtsFromContent(db);
  const current = db.pragma("user_version", { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    const migrate = MIGRATIONS[v];
    if (!migrate) continue;
    const tx = db.transaction(() => {
      migrate(db);
      db.pragma(`user_version = ${v + 1}`);
    });
    tx();
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_episodes_supersedes ON episodes (supersedes)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_episodes_archived_by ON episodes (archived_by)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_episodes_user_id ON episodes (user_id)");
  db.exec("CREATE INDEX IF NOT EXISTS idx_episodes_run_id ON episodes (run_id)");
  // Ticket 02 contract indexes: (owner, project hash, source/type, id) with
  // id last, so recency-ordered scoped reads become index scans. Created after
  // the migrations so the columns exist on fresh and upgraded databases alike.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_episodes_agent_project_source ON episodes (agent_name, project_hash, source, id)",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_episodes_agent_project_type ON episodes (agent_name, project_hash, entry_type, id)",
  );
  // Ticket 03 completion probe: partial index over unbackfilled ids so the
  // "any tags-bearing row with NULL entry type remains?" check is an index
  // probe, never a full scan. Untagged rows (tags NULL/'') decode to NULLs by
  // design and never block completion via the probe predicate.
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_episodes_unbackfilled ON episodes (id) WHERE entry_type IS NULL",
  );
  if (!hasFts5Support(db)) {
    throw new Error("SQLite install lacks FTS5 support required by the Deep Memory Engine.");
  }
}

/**
 * Backfill the external-content FTS index from the episodes table when it is
 * empty or out of step, BEFORE any migration UPDATE runs. Legacy databases
 * predate the FTS table, so schema creation leaves populated episodes beside
 * an empty index; the v3 tag UPDATE then fires the external-content delete
 * path against index rows that were never inserted, which hides legacy rows
 * from MATCH and corrupts the vtab (SQLITE_CORRUPT_VTAB / malformed image) on
 * the first write — on every open, since executeSchema runs each time.
 * A no-op for fresh (empty) and already-indexed databases.
 *
 * Probe note: `COUNT(*)` on the FTS table itself is useless here — for
 * external-content tables it counts the content table, not the index. The
 * `_docsize` shadow table holds exactly one row per indexed document and
 * tracks the triggers, so its count IS the indexed-document count. An
 * unreadable shadow table (missing, previously corrupted) also triggers a
 * rebuild, which reconstructs the index from the content table.
 *
 * Performance probe (Ticket 01): compare `MAX(id)` on both sides instead of
 * `COUNT(*)`. `episodes.id` is an INTEGER PRIMARY KEY and
 * `episodes_fts_docsize.id` is its PRIMARY KEY, so both MAX lookups ride the
 * b-tree (O(log n)) instead of scanning both tables on every cold open.
 * COUNT is also wrong here as a mixed probe: prune/delete leaves id gaps, so
 * a MAX-vs-COUNT comparison would rebuild-loop on every open of a healthy
 * pruned store. MAX-vs-MAX stays stable across gaps.
 *
 * Residual limitation: a missing non-max index row alone (present max, hole
 * in the middle) will not trip this probe. That shape is unreachable through
 * the triggers — inserts, deletes, and content/tag/agent updates all mirror
 * into the shadow — so it only arises from manual corruption outside the
 * store API, where the next content write surfaces it loudly.
 */
/**
 * Narrow a legacy wide `episodes_au` trigger (fires on ANY column update) to
 * the content/tags/agent_name column list, once per database. Already-narrow
 * triggers are left untouched, so steady-state opens never DROP — concurrent
 * cold opens cannot interleave into a missing-trigger window or an
 * 'already exists' CREATE failure.
 */
function narrowUpdateTrigger(db: DatabaseType): void {
  let sql: string | null = null;
  try {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'episodes_au'")
      .get() as { sql: string | null } | undefined;
    sql = row?.sql ?? null;
  } catch {
    return;
  }
  if (sql === null) return; // No trigger yet; SCHEMA_SQL creates it.
  if (/AFTER\s+UPDATE\s+OF/i.test(sql)) return; // Already narrow.
  db.exec("DROP TRIGGER IF EXISTS episodes_au");
}

function backfillFtsFromContent(db: DatabaseType): void {
  let maxEpisodes: number | null = null;
  try {
    maxEpisodes = (db.prepare("SELECT MAX(id) AS m FROM episodes").get() as { m: number | null }).m;
  } catch {
    // Missing/corrupt table: migrations below recreate it; the FTS probe
    // cannot run before the content table exists.
    return;
  }
  if (maxEpisodes === null) {
    // Episodes emptied out (e.g. prune-all): a non-empty FTS index would
    // serve ghost MATCH hits, so rebuild it back to empty exactly once.
    try {
      const indexed = (db.prepare("SELECT COUNT(*) AS n FROM episodes_fts_docsize").get() as { n: number }).n;
      if (indexed > 0) {
        db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('rebuild')");
      }
    } catch {
      // Shadow table unreadable here; the unreadable path below rebuilds.
    }
    return;
  }
  let maxIndexed: number | null = null;
  let unreadable = false;
  try {
    maxIndexed = (db.prepare("SELECT MAX(id) AS m FROM episodes_fts_docsize").get() as { m: number | null }).m;
  } catch {
    unreadable = true;
  }
  if (unreadable || maxIndexed !== maxEpisodes) {
    try {
      db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('rebuild')");
    } catch (err) {
      throw new Error(
        "FTS index rebuild failed; run `obagents memory rebuild-db` to restore from the episodes.jsonl mirror",
        { cause: err },
      );
    }
  }
}

export function hasFts5Support(db: DatabaseType): boolean {
  const row = db.prepare(
    "SELECT 1 FROM pragma_module_list() WHERE name = ?",
  ).get("fts5") as { "1": number } | undefined;
  return Boolean(row);
}