import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { openDatabase, type DatabaseType } from "../../src/memory/db.js";
import {
  TYPED_SCOPE_BACKFILL_COMPLETE_KEY,
  TYPED_SCOPE_BACKFILL_CURSOR_KEY,
} from "../../src/memory/schema.js";
import { executeSchema } from "../../src/memory/schema.js";
import { MemoryStore } from "../../src/memory/store.js";
import { recordMemoryEntry } from "../../src/memory/index.js";
import {
  GLOBAL_PROJECT_HASH,
  decodeProjectTag,
  encodeProjectTag,
  normalizeScope,
  projectHashForScope,
} from "../../src/memory/project-tag.js";
import { getProjectHash } from "../../src/vault/project.js";
import { GLOBAL_PROJECT_TAG } from "../../src/utils/constants.js";

// Count raw-input normalizations (each one may issue a realpath syscall) to
// prove the memo stops re-issuing them for repeated identical scopes. The
// wrapper delegates to the real implementation, so behavior is unchanged.
const normalizeCalls = vi.hoisted(() => ({ count: 0 }));
vi.mock("../../src/vault/project.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/vault/project.js")>();
  return {
    ...actual,
    normalizeProjectPath: (projectDir: string) => {
      normalizeCalls.count += 1;
      return actual.normalizeProjectPath(projectDir);
    },
  };
});

describe("typed-scope expand (ticket 02)", () => {
  describe("v6 schema", () => {
    it("fresh databases carry entry_type/project_hash columns and seeded backfill keys", () => {
      const db = openDatabase({ agentName: "typed-schema", inMemory: true });
      try {
        expect(db.pragma("user_version", { simple: true })).toBe(6);
        const cols = db.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
        expect(cols.some((c) => c.name === "entry_type")).toBe(true);
        expect(cols.some((c) => c.name === "project_hash")).toBe(true);
        const meta = db.prepare("SELECT key, value FROM memory_meta").all() as {
          key: string;
          value: string;
        }[];
        const byKey = new Map(meta.map((r) => [r.key, r.value]));
        expect(byKey.get(TYPED_SCOPE_BACKFILL_CURSOR_KEY)).toBe("0");
        expect(byKey.get(TYPED_SCOPE_BACKFILL_COMPLETE_KEY)).toBe("0");
      } finally {
        db.close();
      }
    });

    it("upgrades a v5 database additively, leaving existing rows NULL (unbackfilled)", () => {
      const dir = mkdtempSync(join(tmpdir(), "obagents-typed-v5-"));
      const dbPath = join(dir, "v5.db");
      try {
        // Genuine v5 shape: every column through mirrored_in_prose, but no
        // entry_type / project_hash and no memory_meta table.
        const legacy = new Database(dbPath);
        legacy.exec(
          "CREATE TABLE episodes (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_name TEXT NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, tags TEXT, supersedes INTEGER REFERENCES episodes(id), archived_by INTEGER REFERENCES episodes(id), user_id TEXT, run_id TEXT, metadata TEXT, mirrored_in_prose INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);",
        );
        legacy
          .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)")
          .run("typed-agent", "memory", "pre-upgrade content", "decision,/projects/alpha");
        legacy.close();

        const db = openDatabase({ agentName: "typed-agent", path: dbPath });
        try {
          expect(db.pragma("user_version", { simple: true })).toBe(6);
          const row = db.prepare("SELECT entry_type, project_hash, tags FROM episodes").get() as {
            entry_type: string | null;
            project_hash: string | null;
            tags: string;
          };
          expect(row.tags).toBe("decision,/projects/alpha");
          expect(row.entry_type).toBeNull();
          expect(row.project_hash).toBeNull();
        } finally {
          db.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("dual-write", () => {
    let store: MemoryStore;

    beforeEach(() => {
      store = new MemoryStore("typed-agent", { inMemory: true });
    });

    afterEach(() => {
      store.close();
    });

    it("populates entry_type + project_hash from tags alone (fallback decode)", () => {
      const tags = encodeProjectTag("decision", "/projects/alpha");
      const ep = store.addEpisode({ source: "memory", content: "dual-write fallback", tags });
      expect(ep.tags).toBe(tags);
      expect(ep.entry_type).toBe("decision");
      expect(ep.project_hash).toBe(projectHashForScope("/projects/alpha"));
      const reread = store.getEpisode(ep.id);
      expect(reread?.entry_type).toBe("decision");
      expect(reread?.project_hash).toBe(projectHashForScope("/projects/alpha"));
    });

    it("splits tags on the FIRST comma so comma-bearing scopes stay intact", () => {
      const ep = store.addEpisode({
        source: "memory",
        content: "comma scope content",
        tags: "decision,/data/a,b",
      });
      expect(ep.entry_type).toBe("decision");
      expect(ep.project_hash).toBe(getProjectHash(normalizeScope("/data/a,b")));
    });

    it("stores the global sentinel hash for Global Scope, distinct from unbackfilled NULL", () => {
      const globalEp = store.addEpisode({
        source: "memory",
        content: "global content",
        tags: encodeProjectTag("milestone", GLOBAL_PROJECT_TAG),
      });
      expect(globalEp.project_hash).toBe(GLOBAL_PROJECT_HASH);
      expect(GLOBAL_PROJECT_HASH).toBe("__global__");

      // Legacy shape written without the new columns lands as NULL, never the
      // sentinel: "global" and "not yet migrated" never collide.
      const info = store.rawDb
        .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)")
        .run("typed-agent", "memory", "legacy untagged content", null) as {
        lastInsertRowid: number;
      };
      const legacy = store.getEpisode(info.lastInsertRowid);
      expect(legacy?.entry_type).toBeNull();
      expect(legacy?.project_hash).toBeNull();
      expect(legacy?.project_hash).not.toBe(globalEp.project_hash);
    });

    it("keeps legacy untagged rows visible under Global Scope reads", () => {
      store.rawDb
        .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)")
        .run("typed-agent", "memory", "legacy quokka history", null);
      store.addEpisode({
        source: "memory",
        content: "fresh quokka history",
        tags: encodeProjectTag("decision", GLOBAL_PROJECT_TAG),
      });
      const hits = store.search("quokka", { fallbackRecent: true });
      const contents = hits.map((h) => h.content);
      expect(contents).toContain("legacy quokka history");
      expect(contents).toContain("fresh quokka history");
    });
  });

  describe("recordMemoryEntry threading", () => {
    let tmpRoot: string;
    let db: DatabaseType;

    beforeEach(async () => {
      tmpRoot = await mkdtemp(join(tmpdir(), "obagents-typed-"));
      overrideVaultRoot(tmpRoot);
      db = openDatabase({ agentName: "test", inMemory: true });
    });

    afterEach(async () => {
      db.close();
      overrideVaultRoot(null);
      await rm(tmpRoot, { recursive: true, force: true });
      tmpRoot = "";
    });

    it("threads type and scope into the new columns from the same encode site", async () => {
      const agent = "typed-writer";
      await createAgent(agent);
      const project = join(tmpRoot, "proj");
      const result = await recordMemoryEntry(agent, "decision", "threaded typed scope", {
        project,
        db,
      });
      const row = db.prepare("SELECT entry_type, project_hash, tags FROM episodes WHERE id = ?").get(
        result.entryId,
      ) as { entry_type: string | null; project_hash: string | null; tags: string };
      expect(row.entry_type).toBe("decision");
      expect(row.tags).toBe(`decision,${normalizeScope(project)}`);
      expect(row.project_hash).toBe(projectHashForScope(project));
    });

    it("records Global Scope entries under the sentinel hash", async () => {
      const agent = "typed-global-writer";
      await createAgent(agent);
      const result = await recordMemoryEntry(agent, "milestone", "global typed scope", { db });
      const row = db.prepare("SELECT entry_type, project_hash, tags FROM episodes WHERE id = ?").get(
        result.entryId,
      ) as { entry_type: string | null; project_hash: string | null; tags: string };
      expect(row.entry_type).toBe("milestone");
      expect(row.tags).toBe(`milestone,${GLOBAL_PROJECT_TAG}`);
      expect(row.project_hash).toBe("__global__");
    });
  });

  describe("contract indexes", () => {
    it("indexes (agent_name, project_hash, source, id) and (agent_name, project_hash, entry_type, id)", () => {
      const db = openDatabase({ agentName: "typed-index", inMemory: true });
      try {
        const indexes = db.prepare("PRAGMA index_list('episodes')").all() as { name: string }[];
        const names = indexes.map((i) => i.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "idx_episodes_agent_project_source",
            "idx_episodes_agent_project_type",
          ]),
        );
        const columnsOf = (name: string): string[] =>
          (db.prepare(`PRAGMA index_info('${name}')`).all() as { name: string }[]).map(
            (c) => c.name,
          );
        expect(columnsOf("idx_episodes_agent_project_source")).toEqual([
          "agent_name",
          "project_hash",
          "source",
          "id",
        ]);
        expect(columnsOf("idx_episodes_agent_project_type")).toEqual([
          "agent_name",
          "project_hash",
          "entry_type",
          "id",
        ]);
      } finally {
        db.close();
      }
    });

    it("serves recency-ordered scoped reads from the index (no table scan)", () => {
      const db = openDatabase({ agentName: "typed-plan", inMemory: true });
      try {
        const sourcePlan = db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT id FROM episodes WHERE agent_name = ? AND project_hash = ? AND source = ? ORDER BY id DESC LIMIT ?",
          )
          .all("a", "__global__", "memory", 10) as { detail: string }[];
        expect(sourcePlan.map((r) => r.detail).join("\n")).toMatch(
          /USING (COVERING )?INDEX idx_episodes_agent_project_source/,
        );
        const typePlan = db
          .prepare(
            "EXPLAIN QUERY PLAN SELECT id FROM episodes WHERE agent_name = ? AND project_hash = ? AND entry_type = ? ORDER BY id DESC LIMIT ?",
          )
          .all("a", "__global__", "decision", 10) as { detail: string }[];
        expect(typePlan.map((r) => r.detail).join("\n")).toMatch(
          /USING (COVERING )?INDEX idx_episodes_agent_project_type/,
        );
      } finally {
        db.close();
      }
    });
  });

  describe("decodeProjectTag", () => {
    it("decodes the compound tag on the first comma only", () => {
      expect(decodeProjectTag("decision,/projects/alpha")).toEqual({
        type: "decision",
        scope: "/projects/alpha",
      });
      expect(decodeProjectTag("decision,/data/a,b")).toEqual({
        type: "decision",
        scope: "/data/a,b",
      });
      expect(decodeProjectTag("bare")).toEqual({ type: "bare", scope: null });
      expect(decodeProjectTag(null)).toEqual({ type: null, scope: null });
      expect(decodeProjectTag("")).toEqual({ type: null, scope: null });
    });
  });

  describe("scope memoization", () => {
    it("re-issues no normalization for repeated identical raw inputs", () => {
      normalizeCalls.count = 0;
      const scope = join(tmpdir(), "obagents-memo-probe");
      const first = normalizeScope(scope);
      const second = normalizeScope(scope);
      const third = normalizeScope(`${scope}`);
      expect(second).toBe(first);
      expect(third).toBe(first);
      expect(normalizeCalls.count).toBe(1);
    });

    it("normalizes once per raw spelling on the write path with identical results", () => {
      normalizeCalls.count = 0;
      const dir = join(tmpdir(), "obagents-memo-write");
      const first = encodeProjectTag("decision", `${dir}/`);
      expect(normalizeCalls.count).toBe(1);
      const second = encodeProjectTag("decision", `${dir}/`);
      expect(second).toBe(first);
      expect(normalizeCalls.count).toBe(1);
      // A different spelling of the same directory resolves to the same scope.
      expect(encodeProjectTag("decision", dir)).toBe(first);
    });
  });

  describe("rollback safety", () => {
    it("opens a newer database without running unknown migrations", () => {
      const db = openDatabase({ agentName: "typed-rollback", inMemory: true });
      try {
        db.prepare("INSERT INTO episodes (agent_name, source, content) VALUES (?, ?, ?)").run(
          "typed-rollback",
          "memory",
          "rollback content",
        );
        // A future revision is newer than this binary's MIGRATIONS: the
        // version gate must skip cleanly, preserving data and version.
        db.pragma("user_version = 99");
        executeSchema(db);
        expect(db.pragma("user_version", { simple: true })).toBe(99);
        const row = db.prepare("SELECT content FROM episodes").get() as { content: string };
        expect(row.content).toBe("rollback content");
      } finally {
        db.close();
      }
    });
  });
});
