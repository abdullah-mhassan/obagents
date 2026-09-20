import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { openDatabase, getDbPath } from "../../src/memory/db.js";
import { MemoryStore } from "../../src/memory/store.js";
import { rebuildJsonlFromDb, rebuildDbFromJsonl } from "../../src/memory/rebuild.js";
import { isBackfillComplete } from "../../src/memory/backfill.js";
import { getJsonlPath } from "../../src/memory/jsonl.js";
import { encodeProjectTag, projectHashForScope } from "../../src/memory/project-tag.js";
import { GLOBAL_PROJECT_TAG } from "../../src/utils/constants.js";
import type { Episode } from "../../src/memory/schema.js";

describe("rebuild typed-scope columns (ticket 02 finding)", () => {
  let tmpDir: string;
  const agentName = "rebuild-typed-agent";

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "obagents-rebuild-typed-test-"));
    overrideVaultRoot(tmpDir);
    await createAgent(agentName);
  });

  afterEach(() => {
    overrideVaultRoot(null);
    // Same transient WAL-sidecar rationale as rebuild.test.ts: the file-backed
    // rebuild opens and closes two connections to the same path.
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it("restores entry_type/project_hash recomputed from tags, ignoring stale mirror values", async () => {
    const projectDir = join(tmpDir, "proj");
    const db = openDatabase({ agentName, inMemory: true });
    const store = new MemoryStore(agentName, { db });

    try {
      // Written via the public store seam: typed project scope, Global Scope,
      // a neutral skill tag, and a legacy untagged row (NULL columns).
      const typed = store.addEpisode({
        source: "memory",
        content: "typed decision content",
        tags: encodeProjectTag("decision", projectDir),
      });
      const global = store.addEpisode({
        source: "memory",
        content: "global milestone content",
        tags: encodeProjectTag("milestone", GLOBAL_PROJECT_TAG),
      });
      const neutral = store.addEpisode({
        source: "skill",
        content: "learned skill content",
        tags: "skill",
      });
      const untagged = store.addEpisode({
        source: "memory",
        content: "legacy untagged content",
      });
      const originals = [typed, global, neutral, untagged];

      await rebuildJsonlFromDb(agentName, { db });

      // Mirror skew: one pre-v6 line without the new columns, one with stale
      // values. Rebuild must recompute both from the tags, not trust the line.
      const jsonlPath = getJsonlPath(agentName);
      const lines = readFileSync(jsonlPath, "utf8").trim().split("\n");
      expect(lines).toHaveLength(4);
      const tampered = lines.map((line, i) => {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (i === 0) {
          delete row.entry_type;
          delete row.project_hash;
        }
        if (i === 1) {
          row.entry_type = "stale-type";
          row.project_hash = "stale-hash";
        }
        return JSON.stringify(row);
      });
      writeFileSync(jsonlPath, tampered.join("\n") + "\n", "utf8");

      const dbPath = getDbPath(agentName);
      const count = rebuildDbFromJsonl(agentName, { dbPath });
      expect(count).toBe(4);

      const reopened = openDatabase({ agentName, path: dbPath });
      try {
        const rows = reopened.prepare("SELECT * FROM episodes ORDER BY id ASC").all() as Episode[];
        expect(rows).toHaveLength(4);
        for (let i = 0; i < rows.length; i++) {
          expect(rows[i]!.tags).toBe(originals[i]!.tags);
          expect(rows[i]!.entry_type).toBe(originals[i]!.entry_type);
          expect(rows[i]!.project_hash).toBe(originals[i]!.project_hash);
        }
        // Spot-check the shapes: typed + global carry concrete values while
        // the legacy untagged row stays in the NULL (unbackfilled) third state.
        expect(rows[0]!.entry_type).toBe("decision");
        expect(rows[1]!.project_hash).toBe("__global__");
        expect(rows[3]!.entry_type).toBeNull();
        expect(rows[3]!.project_hash).toBeNull();
        // Restored rows come back migrated: the completion probe passes on a
        // fresh handle and the typed row stays visible on a scoped read
        // through the public store seam.
        expect(isBackfillComplete(reopened)).toBe(true);
        const resurrected = new MemoryStore(agentName, { db: reopened });
        const hits = resurrected
          .search("typed decision", { project: projectDir, fallbackRecent: true })
          .map((h) => h.content);
        expect(hits).toContain("typed decision content");
      } finally {
        reopened.close();
      }
    } finally {
      db.close();
    }
  });

  it("restores migrated rows with exact cross-project isolation after rebuild-from-mirror", async () => {
    const projectA = join(tmpDir, "proj-a");
    const projectB = join(tmpDir, "proj-b");
    const db = openDatabase({ agentName, inMemory: true });
    const store = new MemoryStore(agentName, { db });

    try {
      // Recorded via the public store seam only.
      store.addEpisode({
        source: "memory",
        content: "alpha rebuild quokka decision",
        tags: encodeProjectTag("decision", projectA),
      });
      store.addEpisode({
        source: "memory",
        content: "beta rebuild quokka milestone",
        tags: encodeProjectTag("milestone", projectB),
      });
      store.addEpisode({
        source: "memory",
        content: "global rebuild quokka preference",
        tags: encodeProjectTag("milestone", GLOBAL_PROJECT_TAG),
      });
      store.addEpisode({
        source: "skill",
        content: "rebuild quokka skill",
        tags: "skill",
      });
      store.addEpisode({
        source: "memory",
        content: "legacy rebuild quokka note",
      });

      await rebuildJsonlFromDb(agentName, { db });
    } finally {
      db.close();
    }

    // Delete/rebuild-db from the mirror (no tampering: pure restore path).
    const dbPath = getDbPath(agentName);
    const count = rebuildDbFromJsonl(agentName, { dbPath });
    expect(count).toBe(5);

    const reopened = openDatabase({ agentName, path: dbPath });
    try {
      const rows = reopened.prepare("SELECT * FROM episodes ORDER BY id ASC").all() as Episode[];
      expect(rows).toHaveLength(5);
      // Shared decode path: typed + global carry concrete values, bare-type
      // skill and legacy untagged stay NULL-hash by design.
      expect(rows[0]!.entry_type).toBe("decision");
      expect(rows[0]!.project_hash).toBe(projectHashForScope(projectA));
      expect(rows[1]!.entry_type).toBe("milestone");
      expect(rows[1]!.project_hash).toBe(projectHashForScope(projectB));
      expect(rows[2]!.project_hash).toBe("__global__");
      expect(rows[3]!.entry_type).toBe("skill");
      expect(rows[3]!.project_hash).toBeNull();
      expect(rows[4]!.entry_type).toBeNull();
      expect(rows[4]!.project_hash).toBeNull();
      expect(isBackfillComplete(reopened)).toBe(true);

      // Scoped reads correct through the public store seam on the rebuilt store.
      const rebuilt = new MemoryStore(agentName, { db: reopened });
      const inA = rebuilt
        .search("quokka", { project: projectA, fallbackRecent: true })
        .map((h) => h.content);
      expect(inA).toContain("alpha rebuild quokka decision");
      expect(inA).not.toContain("beta rebuild quokka milestone");
      // Neutral widening stays exact: global, skill, and untagged surface in
      // every project's search; the other project's row never leaks.
      expect(inA).toContain("global rebuild quokka preference");
      expect(inA).toContain("rebuild quokka skill");
      expect(inA).toContain("legacy rebuild quokka note");

      const inB = rebuilt
        .search("quokka", { project: projectB, fallbackRecent: true })
        .map((h) => h.content);
      expect(inB).toContain("beta rebuild quokka milestone");
      expect(inB).not.toContain("alpha rebuild quokka decision");
      expect(inB).toContain("global rebuild quokka preference");
      expect(inB).toContain("rebuild quokka skill");
      expect(inB).toContain("legacy rebuild quokka note");
    } finally {
      reopened.close();
    }
  });
});
