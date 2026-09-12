import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDatabase } from "../../src/memory/db.js";
import { pruneStaleEpisodes } from "../../src/memory/decay.js";
import { addEpisode } from "../../src/memory/fts.js";
import { consolidateMemory } from "../../src/memory/consolidation.js";
import { encodeProjectTag } from "../../src/memory/project-tag.js";
import { getCoreFilePath } from "../../src/vault/project.js";
import { createAgent } from "../../src/vault/agent.js";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseType } from "../../src/memory/db.js";

describe("pruneStaleEpisodes (Memory Decay)", () => {
  let db: DatabaseType;
  const agentName = "test-agent";

  beforeEach(() => {
    db = openDatabase({ agentName, inMemory: true });
  });

  afterEach(() => {
    if (db) db.close();
  });

  it("prunes tool-call episodes older than retention days while leaving recent tool-calls", async () => {
    // Insert an old tool-call episode (60 days old)
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, created_at) VALUES (?, ?, ?, datetime('now', '-60 days'))",
    ).run(agentName, "tool-call", "old tool call 1");

    // Insert a recent tool-call episode (5 days old)
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, created_at) VALUES (?, ?, ?, datetime('now', '-5 days'))",
    ).run(agentName, "tool-call", "recent tool call 2");

    // Insert active memory episode
    addEpisode(db, { agentName, source: "memory", content: "Important decision" });

    const result = await pruneStaleEpisodes(agentName, { db, days: 30 });
    expect(result.prunedToolCalls).toBe(1);
    expect(result.prunedSuperseded).toBe(0);
    expect(result.totalPruned).toBe(1);

    const remaining = db.prepare("SELECT content FROM episodes").all() as { content: string }[];
    expect(remaining.map((r) => r.content)).not.toContain("old tool call 1");
    expect(remaining.map((r) => r.content)).toContain("recent tool call 2");
    expect(remaining.map((r) => r.content)).toContain("Important decision");
  });

  it("prunes memory rows only after the covering consolidation marks them via archived_by", async () => {
    // Ep 1: Active memory
    const ep1 = addEpisode(db, { agentName, source: "memory", content: "Original key decision" });
    // Ep 2: A later consolidation episode that covers ep1
    const consolidation = addEpisode(db, {
      agentName,
      source: "consolidation",
      content: "Summary of memory",
    });

    // Before the consolidation marks its inputs, ep1 is NOT pruned.
    const beforeResult = await pruneStaleEpisodes(agentName, { db });
    expect(beforeResult.prunedSuperseded).toBe(0);

    // The consolidation marks the rows it covers (what consolidateMemory does).
    db.prepare("UPDATE episodes SET archived_by = ? WHERE id = ?").run(consolidation.id, ep1.id);

    const afterResult = await pruneStaleEpisodes(agentName, { db });
    expect(afterResult.prunedSuperseded).toBe(1);

    const remainingIds = (db.prepare("SELECT id FROM episodes").all() as { id: number }[]).map(
      (r) => r.id,
    );
    expect(remainingIds).not.toContain(ep1.id);
    expect(remainingIds).toContain(consolidation.id);
  });

  it("respects dryRun option without modifying database", async () => {
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, created_at) VALUES (?, ?, ?, datetime('now', '-40 days'))",
    ).run(agentName, "tool-call", "stale action");

    const result = await pruneStaleEpisodes(agentName, { db, days: 30, dryRun: true });
    expect(result.prunedToolCalls).toBe(1);
    expect(result.totalPruned).toBe(1);

    const remaining = db.prepare("SELECT COUNT(*) as n FROM episodes").get() as { n: number };
    expect(remaining.n).toBe(1);
  });

  it("never auto-deletes active memory, consolidation, or skill episodes", async () => {
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, created_at) VALUES (?, ?, ?, datetime('now', '-100 days'))",
    ).run(agentName, "memory", "Old active memory");
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, created_at) VALUES (?, ?, ?, datetime('now', '-100 days'))",
    ).run(agentName, "consolidation", "Old consolidation summary");
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, created_at) VALUES (?, ?, ?, datetime('now', '-100 days'))",
    ).run(agentName, "skill", "Old skill receipt");

    const result = await pruneStaleEpisodes(agentName, { db, days: 30 });
    expect(result.totalPruned).toBe(0);

    const count = (db.prepare("SELECT COUNT(*) as n FROM episodes").get() as { n: number }).n;
    expect(count).toBe(3);
  });
});

describe("Scope Containment: global consolidation touches only global rows", () => {
  let tmpDir: string;
  const agentName = "containment-agent";

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "obagents-containment-"));
    overrideVaultRoot(tmpDir);
    await createAgent(agentName);
  });

  afterEach(() => {
    overrideVaultRoot(null);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("a global consolidation marks only global-owned memory rows, leaving other projects' knowledge active", async () => {
    const db = openDatabase({ agentName });
    try {
      addEpisode(db, {
        agentName,
        source: "memory",
        content: "alpha decision",
        tags: "milestone,/projects/alpha",
      });
      addEpisode(db, {
        agentName,
        source: "memory",
        content: "beta decision",
        tags: "milestone,/projects/beta",
      });
      addEpisode(db, {
        agentName,
        source: "memory",
        content: "global preference",
        tags: "milestone,__global__",
      });
      // Legacy row written before structured tagging existed.
      addEpisode(db, { agentName, source: "memory", content: "legacy untagged note" });

      // No projectDir: the operation is scoped to the __global__ sentinel and
      // must not touch rows tagged for other projects. Auto-prune is deferred
      // so the archived_by marks can be asserted before decay consumes them.
      await consolidateMemory(agentName, "global summary", { db, autoPrune: false });

      const rows = db
        .prepare(
          "SELECT content, archived_by FROM episodes WHERE agent_name = ? AND source = 'memory'",
        )
        .all(agentName) as { content: string; archived_by: number | null }[];
      const markByContent = new Map(rows.map((r) => [r.content, r.archived_by]));

      // Other projects' structured knowledge stays active...
      expect(markByContent.get("alpha decision")).toBeNull();
      expect(markByContent.get("beta decision")).toBeNull();
      // ...while global-tagged AND legacy untagged rows are covered by the archive.
      expect(markByContent.get("global preference")).not.toBeNull();
      expect(markByContent.get("legacy untagged note")).not.toBeNull();

      // Decay prunes whatever archived_by covers — exactly the global-owned pair.
      const prune = await pruneStaleEpisodes(agentName, { db });
      expect(prune.prunedSuperseded).toBe(2);

      const survivors = (
        db.prepare("SELECT content FROM episodes WHERE agent_name = ?").all(agentName) as {
          content: string;
        }[]
      ).map((r) => r.content);
      expect(survivors).toContain("alpha decision");
      expect(survivors).toContain("beta decision");
      // The covering consolidation episode itself is never decayed.
      const consolidations = (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM episodes WHERE agent_name = ? AND source = 'consolidation'",
          )
          .get(agentName) as { n: number }
      ).n;
      expect(consolidations).toBe(1);
      expect(survivors).not.toContain("global preference");
      expect(survivors).not.toContain("legacy untagged note");
    } finally {
      db.close();
    }
  });
});

describe("consolidateMemory auto-pruning integration", () => {
  let tmpDir: string;
  const agentName = "auto-prune-agent";

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "obagents-decay-test-"));
    overrideVaultRoot(tmpDir);
    await createAgent(agentName);
  });

  afterEach(() => {
    overrideVaultRoot(null);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("automatically prunes stale tool-calls during consolidation", async () => {
    const db = openDatabase({ agentName });
    try {
      db.prepare(
        "INSERT INTO episodes (agent_name, source, content, created_at) VALUES (?, ?, ?, datetime('now', '-60 days'))",
      ).run(agentName, "tool-call", "stale tool call to auto prune");

      await consolidateMemory(agentName, "Consolidation summary", { db });

      const staleCount = (
        db
          .prepare(
            "SELECT COUNT(*) as n FROM episodes WHERE source = 'tool-call' AND content = 'stale tool call to auto prune'",
          )
          .get() as { n: number }
      ).n;
      expect(staleCount).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe("Ticket 05/R4: consolidation auto-prune stays inside its own scope", () => {
  let tmpDir: string;
  const agentName = "scope-prune-agent";

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "obagents-scope-prune-"));
    overrideVaultRoot(tmpDir);
    await createAgent(agentName);
  });

  afterEach(() => {
    overrideVaultRoot(null);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function staleToolCall(db: DatabaseType, tags: string, content: string): void {
    db.prepare(
      "INSERT INTO episodes (agent_name, source, content, tags, created_at) VALUES (?, 'tool-call', ?, ?, datetime('now', '-60 days'))",
    ).run(agentName, content, tags);
  }

  it("consolidating project P prunes P's stale rows while Q and Global Scope rows survive", async () => {
    const projectP = join(tmpDir, "proj-p");
    const projectQ = join(tmpDir, "proj-q");
    await mkdir(projectP, { recursive: true });
    await mkdir(projectQ, { recursive: true });

    const db = openDatabase({ agentName });
    try {
      // Stale tool-call history in three scopes: only P's may go.
      staleToolCall(db, encodeProjectTag("tool-call", projectP), "stale p tool call");
      staleToolCall(db, encodeProjectTag("tool-call", projectQ), "stale q tool call");
      staleToolCall(db, encodeProjectTag("tool-call", "__global__"), "stale global tool call");

      // Archived memory in Q (covered by Q's own earlier Consolidation) must
      // survive a P consolidation even though it is prune-eligible.
      addEpisode(db, {
        agentName,
        source: "memory",
        content: "q archived decision",
        tags: encodeProjectTag("milestone", projectQ),
      });
      const qConsolidation = addEpisode(db, {
        agentName,
        source: "consolidation",
        content: "q summary",
        tags: encodeProjectTag("consolidation", projectQ),
      });
      db.prepare("UPDATE episodes SET archived_by = ? WHERE content = ?").run(
        qConsolidation.id,
        "q archived decision",
      );
      addEpisode(db, {
        agentName,
        source: "memory",
        content: "p active decision",
        tags: encodeProjectTag("milestone", projectP),
      });

      const qRowsBefore = (
        db.prepare("SELECT COUNT(*) AS n FROM episodes WHERE agent_name = ?").get(agentName) as { n: number }
      ).n;

      // The project-P working memory file the Consolidation archives.
      const memoryPath = getCoreFilePath(agentName, "MEMORY.md", projectP);
      await mkdir(dirname(memoryPath), { recursive: true });
      await writeFile(memoryPath, "old p working memory", "utf8");

      await consolidateMemory(agentName, "p summary", { db, projectDir: projectP });

      const contents = (
        db.prepare("SELECT content FROM episodes WHERE agent_name = ?").all(agentName) as { content: string }[]
      ).map((r) => r.content);

      // In-scope decay still works: P's stale tool call is gone...
      expect(contents).not.toContain("stale p tool call");
      // ...while every other scope's rows are preserved.
      expect(contents).toContain("stale q tool call");
      expect(contents).toContain("stale global tool call");
      expect(contents).toContain("q archived decision");
      expect(contents).toContain("q summary");

      // Q lost nothing: row counts outside P are unchanged apart from P's own
      // archive episode and the decay of P's stale rows.
      const qSurvivors = contents.filter((c) => c === "stale q tool call" || c === "q archived decision" || c === "q summary");
      expect(qSurvivors).toHaveLength(3);
      expect(qRowsBefore).toBe(6);
    } finally {
      db.close();
    }
  });

  it("a scoped prune deletes only that scope while an agent-wide prune still covers everything", async () => {
    const projectP = join(tmpDir, "proj-p");
    const projectQ = join(tmpDir, "proj-q");
    await mkdir(projectP, { recursive: true });
    await mkdir(projectQ, { recursive: true });

    const db = openDatabase({ agentName });
    try {
      staleToolCall(db, encodeProjectTag("tool-call", projectP), "scoped p tool call");
      staleToolCall(db, encodeProjectTag("tool-call", projectQ), "scoped q tool call");

      const scoped = await pruneStaleEpisodes(agentName, { db, scope: { project: projectP } });
      expect(scoped.prunedToolCalls).toBe(1);

      let contents = (
        db.prepare("SELECT content FROM episodes WHERE agent_name = ?").all(agentName) as { content: string }[]
      ).map((r) => r.content);
      expect(contents).not.toContain("scoped p tool call");
      expect(contents).toContain("scoped q tool call");

      // Explicit maintenance without a scope stays agent-wide.
      const wide = await pruneStaleEpisodes(agentName, { db });
      expect(wide.prunedToolCalls).toBe(1);
      contents = (
        db.prepare("SELECT content FROM episodes WHERE agent_name = ?").all(agentName) as { content: string }[]
      ).map((r) => r.content);
      expect(contents).not.toContain("scoped q tool call");
    } finally {
      db.close();
    }
  });
});
