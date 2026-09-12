import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { openDatabase } from "../../src/memory/db.js";
import { executeSchema, hasFts5Support } from "../../src/memory/schema.js";
import { normalizeProjectPath } from "../../src/vault/project.js";
import type { Episode } from "../../src/memory/schema.js";

describe("database initialization", () => {
  const createTestDb = () => openDatabase({ agentName: "test", inMemory: true });

  it("opens an in-memory database with the episodes table", () => {
    const db = createTestDb();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'episodes'")
      .get() as { name: string } | undefined;
    expect(tables?.name).toBe("episodes");
    db.close();
  });

  it("creates the episodes_fts virtual table when FTS5 is available", () => {
    const db = createTestDb();
    if (!hasFts5Support(db)) {
      // FTS5 unavailable in this environment; skip the test gracefully
      db.close();
      return;
    }
    const vtables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'episodes_fts'")
      .get() as { name: string } | undefined;
    expect(vtables?.name).toBe("episodes_fts");
    db.close();
  });

  it("creates indexes on agent_name, (agent_name, source), and supersedes", () => {
    const db = createTestDb();
    const indexes = db.prepare("PRAGMA index_list('episodes')").all() as { name: string }[];
    expect(indexes.map((i) => i.name)).toEqual(
      expect.arrayContaining([
        "idx_episodes_agent_name",
        "idx_episodes_agent_source",
        "idx_episodes_supersedes",
      ]),
    );
    db.close();
  });

  it("sets busy_timeout so concurrent writers queue instead of failing", () => {
    const db = createTestDb();
    expect(db.pragma("busy_timeout", { simple: true })).toBe(5000);
    db.close();
  });

  it("creates the AFTER INSERT trigger", () => {
    const db = createTestDb();
    const trigger = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'episodes_ai'")
      .get() as { name: string } | undefined;
    expect(trigger?.name).toBe("episodes_ai");
    db.close();
  });

  it("creates the AFTER DELETE and AFTER UPDATE triggers", () => {
    const db = createTestDb();
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
      .all() as { name: string }[];
    expect(names.map((r) => r.name)).toEqual(
      expect.arrayContaining(["episodes_ad", "episodes_au", "episodes_ai"]),
    );
    db.close();
  });
});

describe("episodes + FTS5 trigger synchronization", () => {
  const createTestDb = () => openDatabase({ agentName: "test", inMemory: true });

  it("FTS index is populated automatically by triggers on INSERT", () => {
    const db = createTestDb();
    if (!hasFts5Support(db)) {
      db.close();
      return;
    }
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)",
    ).run("tester", "consolidation", "the quick brown fox jumps over watermelon", "archived");
    const ftsRows = db
      .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'watermelon'")
      .all() as { rowid: number }[];
    expect(ftsRows).toHaveLength(1);
    db.close();
  });

  it("FTS index entry is removed on DELETE", () => {
    const db = createTestDb();
    if (!hasFts5Support(db)) {
      db.close();
      return;
    }
    const info = db.prepare(
      "INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)",
    ).run("tester", "consolidation", "watermelon here", null) as { lastInsertRowid: number };
    db.prepare("DELETE FROM episodes WHERE id = ?").run(info.lastInsertRowid);
    const ftsRows = db
      .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'watermelon'")
      .all() as { rowid: number }[];
    expect(ftsRows).toHaveLength(0);
    db.close();
  });

  it("FTS index is updated on UPDATE", () => {
    const db = createTestDb();
    if (!hasFts5Support(db)) {
      db.close();
      return;
    }
    const info = db.prepare(
      "INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)",
    ).run("tester", "consolidation", "old content", null) as { lastInsertRowid: number };
    db.prepare("UPDATE episodes SET content = ? WHERE id = ?").run("watermelon new content", info.lastInsertRowid);
    const oldRows = db
      .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'old'")
      .all() as { rowid: number }[];
    const newRows = db
      .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'watermelon'")
      .all() as { rowid: number }[];
    expect(oldRows).toHaveLength(0);
    expect(newRows).toHaveLength(1);
    db.close();
  });

  it("episodes row shape matches the Episode type with supersedes", () => {
    const db = createTestDb();
    const ep1 = db.prepare(
      "INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)",
    ).run("alpha", "action", "first", "a") as { lastInsertRowid: number };
    const ep2Info = db.prepare(
      "INSERT INTO episodes (agent_name, source, content, tags, supersedes) VALUES (?, ?, ?, ?, ?)",
    ).run("alpha", "action", "hello", "a,b", ep1.lastInsertRowid) as { lastInsertRowid: number };
    const row = db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep2Info.lastInsertRowid) as Episode;
    expect(row.agent_name).toBe("alpha");
    expect(row.source).toBe("action");
    expect(row.content).toBe("hello");
    expect(row.tags).toBe("a,b");
    expect(row.supersedes).toBe(ep1.lastInsertRowid);
    expect(row.created_at).toBeTruthy();
    db.close();
  });

  it("migrates existing file-backed table without supersedes column automatically on openDatabase", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "obagents-db-test-"));
    const dbPath = join(tmpDir, "legacy.db");

    const legacyDb = new Database(dbPath);
    legacyDb.exec(
      "CREATE TABLE episodes (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_name TEXT NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, tags TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);",
    );
    legacyDb
      .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)")
      .run("legacy-agent", "memory", "legacy episode content", "tag1");
    legacyDb.close();

    try {
      const db = openDatabase({ agentName: "legacy-agent", path: dbPath });

      const cols = db.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
      expect(cols.some((c) => c.name === "supersedes")).toBe(true);

      const legacyRow = db.prepare("SELECT * FROM episodes WHERE id = 1").get() as Episode;
      expect(legacyRow).toBeDefined();
      expect(legacyRow.agent_name).toBe("legacy-agent");
      expect(legacyRow.content).toBe("legacy episode content");
      expect(legacyRow.supersedes).toBeNull();

      const info = db
        .prepare(
          "INSERT INTO episodes (agent_name, source, content, tags, supersedes) VALUES (?, ?, ?, ?, ?)",
        )
        .run("legacy-agent", "memory", "new episode content", "tag2", legacyRow.id) as { lastInsertRowid: number };
      const newRow = db.prepare("SELECT * FROM episodes WHERE id = ?").get(info.lastInsertRowid) as Episode;
      expect(newRow.supersedes).toBe(legacyRow.id);

      db.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("v3 Project Tag canonicalization migration", () => {
  it("rewrites raw-path tag segments to canonical form on reopen, leaving non-path segments verbatim", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "obagents-tag-mig-"));
    const dbPath = join(tmpDir, "migrate.db");
    try {
      // Fresh db with current code runs every migration up to the latest
      // revision; we then roll user_version back to simulate a database last
      // touched before the canonicalization revision existed.
      const fresh = openDatabase({ agentName: "test", path: dbPath });
      expect(fresh.pragma("user_version", { simple: true })).toBe(5);

      const realProj = join(tmpDir, "OldProj");
      mkdirSync(realProj, { recursive: true });
      // Old-format tags exactly as pre-canonicalization writes stored them:
      // resolved-but-raw absolute path segments in differing spellings.
      const oldTags = [
        `milestone,${realProj}/`, // trailing slash
        `decision,${join(tmpDir, "Nested")}/./Shared`, // dot segment, dead dirs
        `bug-fixed,${join(tmpDir, "Gone")}/../GoneCase`, // renamed dir, dead path
        "skill,my-cool-skill", // skill names are not paths
        "milestone,__global__", // the sentinel is never path-shaped
        "ops", // arbitrary CLI label segment
      ];
      const insert = fresh.prepare(
        "INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)",
      );
      insert.run("tester", "memory", "trailing slash row", oldTags[0]);
      insert.run("tester", "memory", "dot segment row", oldTags[1]);
      insert.run("tester", "memory", "dead renamed row", oldTags[2]);
      insert.run("tester", "skill", "skill name row", oldTags[3]);
      insert.run("tester", "memory", "sentinel row", oldTags[4]);
      insert.run("tester", "action", "plain label row", oldTags[5]);

      // Guard against a vacuous pass: every path-like fixture must genuinely
      // differ from its canonical form before the migration runs.
      const expectedTags = [
        `milestone,${normalizeProjectPath(realProj)}`,
        `decision,${normalizeProjectPath(join(tmpDir, "Nested", "Shared"))}`,
        `bug-fixed,${normalizeProjectPath(join(tmpDir, "GoneCase"))}`,
        oldTags[3],
        oldTags[4],
        oldTags[5],
      ];
      for (let i = 0; i < 3; i++) {
        expect(oldTags[i]).not.toBe(expectedTags[i]);
      }

      fresh.pragma("user_version = 2");
      fresh.close();

      const migrated = openDatabase({ agentName: "test", path: dbPath });
      try {
        expect(migrated.pragma("user_version", { simple: true })).toBe(5);
        const readTags = () =>
          (migrated.prepare("SELECT tags FROM episodes ORDER BY id").all() as { tags: string }[]).map(
            (r) => r.tags,
          );
        expect(readTags()).toEqual(expectedTags);

        // The episodes_au trigger kept the FTS mirror in sync during rewrite.
        if (hasFts5Support(migrated)) {
          const ftsTags = (
            migrated.prepare("SELECT tags FROM episodes_fts ORDER BY rowid").all() as {
              tags: string;
            }[]
          ).map((r) => r.tags);
          expect(ftsTags).toEqual(expectedTags);
        }
      } finally {
        migrated.close();
      }

      // Repeated opens are no-ops: the version gate holds and canonical input
      // is a fixed point of normalization anyway.
      const again = openDatabase({ agentName: "test", path: dbPath });
      try {
        expect(again.pragma("user_version", { simple: true })).toBe(5);
        expect(
          (again.prepare("SELECT tags FROM episodes ORDER BY id").all() as { tags: string }[]).map(
            (r) => r.tags,
          ),
        ).toEqual(expectedTags);
      } finally {
        again.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("falls back to plain resolution for dead absolute paths instead of throwing", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "obagents-tag-dead-"));
    const dbPath = join(tmpDir, "dead.db");
    try {
      const fresh = openDatabase({ agentName: "test", path: dbPath });
      fresh
        .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)")
        .run("tester", "memory", "deleted project row", `decision,${tmpDir}/Deleted-Project`);
      fresh.pragma("user_version = 2");
      fresh.close();

      const migrated = openDatabase({ agentName: "test", path: dbPath });
      try {
        const row = migrated.prepare("SELECT tags FROM episodes WHERE id = 1").get() as {
          tags: string;
        };
        // The directory no longer exists, so realpath falls back to resolve —
        // the segment stays resolvable-shaped rather than aborting the open.
        expect(row.tags).toBe(`decision,${normalizeProjectPath(join(tmpDir, "Deleted-Project"))}`);
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("leaves comma-bearing path scopes byte-identical through migration (comma-safe)", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "obagents-tag-comma-"));
    const dbPath = join(tmpDir, "comma.db");
    try {
      const fresh = openDatabase({ agentName: "test", path: dbPath });
      expect(fresh.pragma("user_version", { simple: true })).toBe(5);

      // Minimal shape: a type segment plus an absolute path scope that itself
      // contains a comma. Only the FIRST comma is structural.
      const commaTags = ["milestone,/data/a,b"];
      fresh
        .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)")
        .run("tester", "memory", "comma literal row", commaTags[0]);

      fresh.pragma("user_version = 2");
      fresh.close();

      const migrated = openDatabase({ agentName: "test", path: dbPath });
      try {
        expect(migrated.pragma("user_version", { simple: true })).toBe(5);
        const readTags = () =>
          (migrated.prepare("SELECT tags FROM episodes ORDER BY id").all() as { tags: string }[]).map(
            (r) => r.tags,
          );
        // Byte-identical survival: a scope candidate containing further commas
        // is never rewritten.
        expect(readTags()).toEqual(commaTags);
      } finally {
        migrated.close();
      }

      // Fixed point: a second migration pass changes nothing either.
      const again = openDatabase({ agentName: "test", path: dbPath });
      try {
        expect(again.pragma("user_version", { simple: true })).toBe(5);
        expect(
          (again.prepare("SELECT tags FROM episodes ORDER BY id").all() as { tags: string }[]).map(
            (r) => r.tags,
          ),
        ).toEqual(commaTags);
      } finally {
        again.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("backfills the FTS index for legacy databases so pre-migration rows stay searchable", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "obagents-fts-backfill-"));
    const dbPath = join(tmpDir, "legacy.db");

    const legacyDb = new Database(dbPath);
    legacyDb.exec(
      "CREATE TABLE episodes (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_name TEXT NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, tags TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);",
    );
    // Tags shaped to trigger the v3 canonicalization UPDATE (the trailing
    // slash differs from the canonical scope form), with rare content tokens
    // that never appear in the path-shaped tags.
    legacyDb
      .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)")
      .run("legacy-agent", "memory", "zephyrquill quillback content", `milestone,${tmpDir}/`);
    legacyDb.close();

    try {
      const db = openDatabase({ agentName: "legacy-agent", path: dbPath });
      try {
        if (!hasFts5Support(db)) {
          return;
        }
        // The pre-migration Episode is visible to full-text search...
        const hits = db
          .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'zephyrquill'")
          .all() as { rowid: number }[];
        expect(hits).toHaveLength(1);

        // ...and later writes keep the index healthy instead of throwing
        // SQLITE_CORRUPT_VTAB.
        db.prepare("UPDATE episodes SET content = ? WHERE id = ?").run("zephyrquill updated content", 1);
        const rehits = db
          .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'zephyrquill'")
          .all() as { rowid: number }[];
        expect(rehits).toHaveLength(1);
        const stale = db
          .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'quillback'")
          .all() as { rowid: number }[];
        expect(stale).toHaveLength(0);
      } finally {
        db.close();
      }

      // executeSchema runs on every open: a second open stays searchable too.
      const again = openDatabase({ agentName: "legacy-agent", path: dbPath });
      try {
        if (!hasFts5Support(again)) {
          return;
        }
        const hits = again
          .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'zephyrquill'")
          .all() as { rowid: number }[];
        expect(hits).toHaveLength(1);
      } finally {
        again.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
