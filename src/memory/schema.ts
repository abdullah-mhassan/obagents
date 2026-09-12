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

CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts, rowid, agent_name, content, tags)
  VALUES('delete', old.id, old.agent_name, old.content, old.tags);
  INSERT INTO episodes_fts(rowid, agent_name, content, tags)
  VALUES (new.id, new.agent_name, new.content, new.tags);
END;
`;

import type { Database as DatabaseType } from "better-sqlite3";
import { normalizeScope } from "./project-tag.js";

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
];

export function executeSchema(db: DatabaseType): void {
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
 */
function backfillFtsFromContent(db: DatabaseType): void {
  const episodes = db.prepare("SELECT COUNT(*) AS c FROM episodes").get() as { c: number };
  if (episodes.c === 0) return;
  let indexed = -1;
  try {
    indexed = (db.prepare("SELECT COUNT(*) AS c FROM episodes_fts_docsize").get() as { c: number }).c;
  } catch {
    indexed = -1;
  }
  if (indexed !== episodes.c) {
    db.exec("INSERT INTO episodes_fts(episodes_fts) VALUES('rebuild')");
  }
}

export function hasFts5Support(db: DatabaseType): boolean {
  const row = db.prepare(
    "SELECT 1 FROM pragma_module_list() WHERE name = ?",
  ).get("fts5") as { "1": number } | undefined;
  return Boolean(row);
}