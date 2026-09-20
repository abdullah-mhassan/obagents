import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, readFileSync, mkdtempSync, rmSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { openDatabase, getDbPath } from "../../src/memory/db.js";
import { MemoryStore } from "../../src/memory/store.js";
import { rebuildJsonlFromDb, rebuildDbFromJsonl } from "../../src/memory/rebuild.js";
import { getJsonlPath } from "../../src/memory/jsonl.js";
import { logger } from "../../src/utils/logger.js";
import type { Episode } from "../../src/memory/schema.js";

describe("01 safety prefactor", () => {
  describe("narrowed episodes_au trigger", () => {
    it("flag-only write leaves FTS index untouched (row count stable, search unchanged)", () => {
      const store = new MemoryStore("safety-agent", { inMemory: true });
      try {
        const ep = store.addEpisode({
          source: "memory",
          content: "safety prefactor zephyrquill unique token",
          tags: ["v1"],
        });
        const beforeCount = (
          store.rawDb.prepare("SELECT COUNT(*) AS c FROM episodes_fts_docsize").get() as { c: number }
        ).c;
        const beforeHits = store.search("zephyrquill", {}).map((h) => h.id);

        store.setEpisodeMirrored(ep.id, 1);

        const afterCount = (
          store.rawDb.prepare("SELECT COUNT(*) AS c FROM episodes_fts_docsize").get() as { c: number }
        ).c;
        const afterHits = store.search("zephyrquill", {}).map((h) => h.id);

        expect(afterCount).toBe(beforeCount);
        expect(afterHits).toEqual(beforeHits);
        expect(afterHits).toContain(ep.id);
      } finally {
        store.close();
      }
    });

    it("content/tag/agent_name writes still refresh the FTS index", () => {
      const store = new MemoryStore("safety-agent", { inMemory: true });
      try {
        const ep = store.addEpisode({
          source: "memory",
          content: "original content quillback",
        });
        expect(store.search("quillback", {}).some((h) => h.id === ep.id)).toBe(true);

        store.rawDb.prepare("UPDATE episodes SET content = ? WHERE id = ?").run("updated zephyrquill content", ep.id);
        expect(store.search("zephyrquill", {}).some((h) => h.id === ep.id)).toBe(true);
        expect(store.search("quillback", {}).some((h) => h.id === ep.id)).toBe(false);
      } finally {
        store.close();
      }
    });

    it("trigger definition is narrowed to content columns", () => {
      const db = openDatabase({ agentName: "test", inMemory: true });
      try {
        const row = db
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'episodes_au'")
          .get() as { sql: string };
        expect(row.sql).toMatch(/AFTER UPDATE OF/i);
        expect(row.sql).toMatch(/content/i);
      } finally {
        db.close();
      }
    });
  });

  describe("MAX(id) parity probe", () => {
    it("fresh empty DB opens as a no-op", () => {
      const db = openDatabase({ agentName: "test", inMemory: true });
      try {
        const episodes = db.prepare("SELECT MAX(id) AS m FROM episodes").get() as { m: number | null };
        expect(episodes.m).toBeNull();
      } finally {
        db.close();
      }
    });

    it("pruned DB with id gaps does not rebuild-loop on reopen", () => {
      const tmpDir = mkdtempSync(join(tmpdir(), "obagents-safety-probe-"));
      const dbPath = join(tmpDir, "gaps.db");
      try {
        const db = openDatabase({ agentName: "test", path: dbPath });
        db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
          "a",
          "memory",
          "gap alpha zephyrquill",
          null,
        );
        db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
          "a",
          "memory",
          "gap beta to prune",
          null,
        );
        db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
          "a",
          "memory",
          "gap gamma zephyrquill",
          null,
        );
        // Prune the middle row to leave an id gap.
        db.prepare("DELETE FROM episodes WHERE id = ?").run(2);
        db.close();

        const reopen1 = openDatabase({ agentName: "test", path: dbPath });
        try {
          const maxEp = reopen1.prepare("SELECT MAX(id) AS m FROM episodes").get() as { m: number };
          const maxFts = reopen1
            .prepare("SELECT MAX(id) AS m FROM episodes_fts_docsize")
            .get() as { m: number };
          expect(maxEp.m).toBe(3);
          expect(maxFts.m).toBe(3);
          const hits = reopen1
            .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'zephyrquill'")
            .all() as { rowid: number }[];
          expect(hits).toHaveLength(2);
        } finally {
          reopen1.close();
        }

        // Second open must be equally stable (no rebuild-loop).
        const reopen2 = openDatabase({ agentName: "test", path: dbPath });
        try {
          const rows = reopen2.prepare("SELECT * FROM episodes ORDER BY id").all() as Episode[];
          expect(rows.map((r) => r.id)).toEqual([1, 3]);
          const hits = reopen2
            .prepare("SELECT rowid FROM episodes_fts WHERE episodes_fts MATCH 'zephyrquill'")
            .all() as { rowid: number }[];
          expect(hits).toHaveLength(2);
        } finally {
          reopen2.close();
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe("rebuild-db force gate", () => {
    let tmpDir: string;
    const agentName = "safety-rebuild-agent";

    beforeEach(async () => {
      tmpDir = mkdtempSync(join(tmpdir(), "obagents-safety-"));
      overrideVaultRoot(tmpDir);
      await createAgent(agentName);
    });

    afterEach(() => {
      overrideVaultRoot(null);
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    });

    it("throws fail-loud when live DB is ahead and force is not set (no destruction)", async () => {
      const dbPath = getDbPath(agentName);
      const db = openDatabase({ agentName, path: dbPath });
      try {
        const { addEpisode } = await import("../../src/memory/fts.js");
        addEpisode(db, { agentName, source: "memory", content: "mirrored one" });
        addEpisode(db, { agentName, source: "memory", content: "mirrored two" });
        await rebuildJsonlFromDb(agentName, { db });
        // Live moves ahead of the mirror.
        addEpisode(db, { agentName, source: "memory", content: "newer live only" });
      } finally {
        db.close();
      }

      expect(() => rebuildDbFromJsonl(agentName, { dbPath })).toThrow(/rebuild-jsonl.*--force/s);

      const live = openDatabase({ agentName, path: dbPath });
      try {
        const rows = live.prepare("SELECT * FROM episodes ORDER BY id").all() as Episode[];
        expect(rows).toHaveLength(3);
      } finally {
        live.close();
      }
    });

    it("restores with --force when live DB is ahead", async () => {
      const dbPath = getDbPath(agentName);
      const db = openDatabase({ agentName, path: dbPath });
      try {
        const { addEpisode } = await import("../../src/memory/fts.js");
        addEpisode(db, { agentName, source: "memory", content: "mirrored one" });
        addEpisode(db, { agentName, source: "memory", content: "mirrored two" });
        await rebuildJsonlFromDb(agentName, { db });
        addEpisode(db, { agentName, source: "memory", content: "newer live only" });
      } finally {
        db.close();
      }

      const count = rebuildDbFromJsonl(agentName, { dbPath, force: true });
      expect(count).toBe(2);

      const live = openDatabase({ agentName, path: dbPath });
      try {
        const rows = live.prepare("SELECT * FROM episodes ORDER BY id").all() as Episode[];
        expect(rows).toHaveLength(2);
      } finally {
        live.close();
      }
    });
  });

  describe("malformed JSONL quarantine", () => {
    let tmpDir: string;
    const agentName = "safety-quarantine-agent";

    beforeEach(async () => {
      tmpDir = mkdtempSync(join(tmpdir(), "obagents-safety-q-"));
      overrideVaultRoot(tmpDir);
      await createAgent(agentName);
    });

    afterEach(() => {
      overrideVaultRoot(null);
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    });

    it("quarantines malformed lines to a sidecar and reports the count", async () => {
      const dbPath = getDbPath(agentName);
      const db = openDatabase({ agentName, path: dbPath });
      try {
        const { addEpisode } = await import("../../src/memory/fts.js");
        addEpisode(db, { agentName, source: "memory", content: "good one" });
        addEpisode(db, { agentName, source: "memory", content: "good two" });
        await rebuildJsonlFromDb(agentName, { db });
      } finally {
        db.close();
      }

      const jsonlPath = getJsonlPath(agentName);
      appendFileSync(jsonlPath, "NOT JSON AT ALL\n", "utf8");
      appendFileSync(jsonlPath, '{"id": "not-a-number"}\n', "utf8");

      const warnSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});
      try {
        const count = rebuildDbFromJsonl(agentName, { dbPath });
        expect(count).toBe(2);

        const sidecar = `${jsonlPath}.quarantine`;
        expect(existsSync(sidecar)).toBe(true);
        const quarantined = readFileSync(sidecar, "utf8");
        expect(quarantined).toContain("NOT JSON AT ALL");
        expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/quarantin.*2/si));
      } finally {
        warnSpy.mockRestore();
      }

      const live = openDatabase({ agentName, path: dbPath });
      try {
        const rows = live.prepare("SELECT * FROM episodes ORDER BY id").all() as Episode[];
        expect(rows).toHaveLength(2);
      } finally {
        live.close();
      }
    });
  });
});
