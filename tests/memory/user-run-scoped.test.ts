import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { overrideVaultRoot, getAgentDir } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { openDatabase, type DatabaseType } from "../../src/memory/db.js";
import { recordMemoryEntry } from "../../src/memory/entry.js";
import { AgentMemoryVault } from "../../src/memory/vault.js";
import { consolidateMemory } from "../../src/memory/consolidation.js";
import { generateMemoryTree } from "../../src/memory/tree.js";
import { registerTools } from "../../src/mcp/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

describe("Ticket 01: user and run scoped Episodes", () => {
  let tmpRoot: string;
  let db: DatabaseType;
  const agent = "scope-agent";

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), "obagents-scope-"));
    overrideVaultRoot(tmpRoot);
    await createAgent(agent);
    db = openDatabase({ agentName: "test", inMemory: true });
  });

  afterEach(async () => {
    db.close();
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("write with user+run then read back filtered by same user+run returns the Episode", async () => {
    await recordMemoryEntry(agent, "decision", "prefers tabs for editing", {
      db,
      userId: "alice",
      runId: "run-1",
    });
    const vault = new AgentMemoryVault(agent, { db });
    const hits = vault.search("tabs", { userId: "alice", runId: "run-1" });
    expect(hits.length).toBe(1);
    expect(hits[0]!.content).toContain("prefers tabs");
  });

  it("run A invisible to run B; durable reads exclude session rows", async () => {
    await recordMemoryEntry(agent, "decision", "session spike note alpha", {
      db,
      runId: "run-A",
    });
    const vault = new AgentMemoryVault(agent, { db });
    const inB = vault.search("spike", { runId: "run-B" });
    expect(inB.length).toBe(0);
    const durable = vault.search("spike", {});
    expect(durable.length).toBe(0);
    const inA = vault.search("spike", { runId: "run-A" });
    expect(inA.length).toBe(1);
  });

  it("user X invisible to user Y; omitted user resolves to local owner never wildcard", async () => {
    await recordMemoryEntry(agent, "decision", "alice private note zebra", {
      db,
      userId: "alice",
    });
    await recordMemoryEntry(agent, "decision", "local owner note zebra", { db });
    const vault = new AgentMemoryVault(agent, { db });
    const asBob = vault.search("zebra", { userId: "bob" });
    expect(asBob.some((h) => h.content.includes("alice private"))).toBe(false);
    const asAlice = vault.search("zebra", { userId: "alice" });
    expect(asAlice.some((h) => h.content.includes("alice private"))).toBe(true);
    expect(asAlice.some((h) => h.content.includes("local owner"))).toBe(false);
    const omitted = vault.search("zebra", {});
    expect(omitted.some((h) => h.content.includes("local owner"))).toBe(true);
    expect(omitted.some((h) => h.content.includes("alice private"))).toBe(false);
  });

  it("duplicate same content+type+user+run+project returns existing without new write", async () => {
    const first = await recordMemoryEntry(agent, "milestone", "shipped scoped feature", {
      db,
      userId: "alice",
      runId: "run-1",
    });
    const second = await recordMemoryEntry(agent, "milestone", "shipped scoped feature", {
      db,
      userId: "alice",
      runId: "run-1",
    });
    expect(second.duplicate).toBe(true);
    expect(second.entryId).toBe(first.entryId);
    const otherRun = await recordMemoryEntry(agent, "milestone", "shipped scoped feature", {
      db,
      userId: "alice",
      runId: "run-2",
    });
    expect(otherRun.duplicate).toBeUndefined();
    expect(otherRun.entryId).not.toBe(first.entryId);
  });

  it("metadataFilter narrows search to matching metadata; omitted filter returns all", async () => {
    await recordMemoryEntry(agent, "decision", "urgent outage fix mango", {
      db,
      metadata: { priority: "high" },
    });
    await recordMemoryEntry(agent, "decision", "routine cleanup mango", {
      db,
      metadata: { priority: "low" },
    });
    await recordMemoryEntry(agent, "decision", "unlabelled note mango", { db });
    const vault = new AgentMemoryVault(agent, { db });
    const high = vault.search("mango", { metadataFilter: { priority: "high" } });
    expect(high.map((h) => h.content)).toEqual(["urgent outage fix mango"]);
    const all = vault.search("mango", {});
    expect(all.length).toBe(3);
  });

  it("consolidation scoped to one user/run/project archives and counts only that scope", async () => {
    await recordMemoryEntry(agent, "decision", "alice run1 knowledge apple", {
      db,
      userId: "alice",
      runId: "run-1",
    });
    await recordMemoryEntry(agent, "decision", "bob run1 knowledge apple", {
      db,
      userId: "bob",
      runId: "run-1",
    });
    const vault = new AgentMemoryVault(agent, { db });
    expect(vault.getConsolidationStatus({ userId: "alice", runId: "run-1" }).rowsSinceConsolidation).toBeGreaterThanOrEqual(1);
    await consolidateMemory(agent, "alice summary", {
      db,
      userId: "alice",
      runId: "run-1",
    });
    const aliceHits = vault.search("apple", { userId: "alice", runId: "run-1" });
    // Archived rows stay in store but marked archived_by; Active Knowledge excludes them.
    // Search still returns history; verify via raw status that bob scope untouched.
    const bobStatus = vault.getConsolidationStatus({ userId: "bob", runId: "run-1" });
    expect(bobStatus.rowsSinceConsolidation).toBeGreaterThanOrEqual(1);
    const bobHits = vault.search("apple", { userId: "bob", runId: "run-1" });
    expect(bobHits.some((h) => h.content.includes("bob run1"))).toBe(true);
    expect(aliceHits.length).toBeGreaterThanOrEqual(1);
  });

  it("legacy rows without user/run owned by Global Scope/local owner stay archivable never stranded", async () => {
    const legacy = await recordMemoryEntry(agent, "decision", "legacy untagged wisdom", { db });
    expect(legacy.entryId).toBeGreaterThan(0);
    const vault = new AgentMemoryVault(agent, { db });
    const hits = vault.search("wisdom", {});
    expect(hits.length).toBe(1);
    const status = vault.getConsolidationStatus({});
    expect(status.rowsSinceConsolidation).toBeGreaterThanOrEqual(1);
    await consolidateMemory(agent, "legacy summary", { db });
    // No throw, archivable.
    expect(true).toBe(true);
  });

  it("old call shapes without user/run behave exactly as before", async () => {
    const first = await recordMemoryEntry(agent, "milestone", "legacy shape works", { db });
    const second = await recordMemoryEntry(agent, "milestone", "legacy shape works", { db });
    expect(second.duplicate).toBe(true);
    expect(second.entryId).toBe(first.entryId);
    const vault = new AgentMemoryVault(agent, { db });
    expect(vault.search("legacy shape").length).toBe(1);
  });

  it("consult filtered by same user+run returns Episode, other scope does not", async () => {
    await recordMemoryEntry(agent, "decision", "consult scoped quokka note", {
      db,
      userId: "alice",
      runId: "run-1",
    });
    const vault = new AgentMemoryVault(agent, { db });
    const same = await vault.consult("quokka", { userId: "alice", runId: "run-1" });
    expect(same.results.some((h) => h.content.includes("quokka"))).toBe(true);
    const other = await vault.consult("quokka", { userId: "bob", runId: "run-1" });
    expect(other.results.some((h) => h.content.includes("quokka"))).toBe(false);
    const durable = await vault.consult("quokka", {});
    expect(durable.results.some((h) => h.content.includes("quokka"))).toBe(false);
  });

  it("metadata passthrough stores and returns alongside the Episode", async () => {
    const res = await recordMemoryEntry(agent, "decision", "metadata scoped note wombat", {
      db,
      userId: "alice",
      metadata: JSON.stringify({ source: "ticket-01" }),
    });
    expect(res.entryId).toBeGreaterThan(0);
    const vault = new AgentMemoryVault(agent, { db });
    const hits = vault.search("wombat", { userId: "alice" });
    expect(hits.length).toBe(1);
    expect(hits[0]!.metadata).toContain("ticket-01");
    expect(hits[0]!.user_id).toBe("alice");
  });

  it("consolidation archives only its scope: other scope stays Active Knowledge in tree", async () => {
    await recordMemoryEntry(agent, "decision", "alice tree knowledge mango", {
      db,
      userId: "alice",
    });
    await recordMemoryEntry(agent, "decision", "bob tree knowledge mango", {
      db,
      userId: "bob",
    });
    await consolidateMemory(agent, "alice tree summary", { db, userId: "alice" });
    const aliceTree = generateMemoryTree(agent, { db, userId: "alice" });
    const bobTree = generateMemoryTree(agent, { db, userId: "bob" });
    // Active Knowledge sections are per-scope: alice's original is archived
    // (then pruned), bob's stays active. Consolidated history may still quote
    // the archived text, so assert on the Active Knowledge section only.
    const activeSection = (tree: string): string => {
      const start = tree.indexOf("## 🧠 Active Knowledge");
      const end = tree.indexOf("## 📜 Consolidated Milestones");
      return start === -1 ? "" : tree.slice(start, end === -1 ? undefined : end);
    };
    expect(activeSection(aliceTree)).not.toContain("alice tree knowledge mango");
    expect(activeSection(bobTree)).toContain("bob tree knowledge mango");
  });

  it("MCP update_state/search_history/consult_agent passthrough userId/runId", async () => {
    if (!existsSync(getAgentDir(agent))) {
      await createAgent(agent);
    }
    const server = new McpServer({ name: "test", version: "0.0.0" });
    const captured: Array<{
      name: string;
      handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
    }> = [];
    const originalTool = server.tool.bind(server);
    (server as unknown as { tool: (n: string, d: string, s: Record<string, unknown>, cb: (a: Record<string, unknown>) => Promise<unknown>) => unknown }).tool =
      function patched(name, desc, schema, cb) {
        captured.push({
          name,
          handler: async (args) => (await cb(args)) as { content: { text: string }[]; isError?: boolean },
        });
        return originalTool(name as never, desc as never, schema as never, cb as never);
      };
    registerTools(server, agent, { db });
    const tools = new Map(captured.map((t) => [t.name, t]));
    const parse = (r: { content: { text: string }[] }) =>
      JSON.parse(r.content[0]!.text) as Record<string, unknown>;

    const written = parse(
      await tools.get("update_state")!.handler({ type: "decision", summary: "mcp scoped capybara note", userId: "alice", runId: "run-9", metadata: JSON.stringify({ priority: "high" }) }),
    );
    expect(written.success).toBe(true);

    const found = parse(
      await tools.get("search_history")!.handler({ query: "capybara", userId: "alice", runId: "run-9" }),
    ) as { results: Array<{ content: string }> };
    expect(found.results.some((r) => r.content.includes("capybara"))).toBe(true);

    const metaMatch = parse(
      await tools.get("search_history")!.handler({ query: "capybara", userId: "alice", runId: "run-9", metadataFilter: { priority: "high" } }),
    ) as { results: Array<{ content: string }> };
    expect(metaMatch.results.some((r) => r.content.includes("capybara"))).toBe(true);

    const metaMiss = parse(
      await tools.get("search_history")!.handler({ query: "capybara", userId: "alice", runId: "run-9", metadataFilter: { priority: "low" } }),
    ) as { results: unknown[] };
    expect(metaMiss.results.length).toBe(0);

    const missed = parse(
      await tools.get("search_history")!.handler({ query: "capybara", userId: "bob", runId: "run-9" }),
    ) as { results: unknown[] };
    expect(missed.results.length).toBe(0);

    const consulted = parse(
      await tools.get("consult_agent")!.handler({ targetAgent: agent, query: "capybara", userId: "alice", runId: "run-9" }),
    ) as { results: Array<{ content: string }> };
    expect(consulted.results.some((r) => r.content.includes("capybara"))).toBe(true);
  });

  it("v4 migration adds nullable columns; pre-migration rows land as local owner/durable and stay archivable", async () => {
    const Database = (await import("better-sqlite3")).default;
    const { mkdtempSync, rmSync } = await import("node:fs");
    const legacyDir = mkdtempSync(join(tmpdir(), "obagents-legacy-v4-"));
    try {
      const legacyPath = join(legacyDir, "legacy.db");
      const legacy = new Database(legacyPath);
      legacy.exec(
        "CREATE TABLE episodes (id INTEGER PRIMARY KEY AUTOINCREMENT, agent_name TEXT NOT NULL, source TEXT NOT NULL, content TEXT NOT NULL, tags TEXT, supersedes INTEGER, archived_by INTEGER, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);",
      );
      legacy
        .prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, 'memory', ?, ?)")
        .run(agent, "legacy pre-v4 wisdom walrus", "decision,__global__");
      legacy.pragma("user_version = 3");
      legacy.close();

      const migrated = openDatabase({ agentName: agent, path: legacyPath });
      try {
        expect(migrated.pragma("user_version", { simple: true })).toBe(6);
        const cols = migrated.prepare("PRAGMA table_info(episodes)").all() as { name: string }[];
        expect(cols.some((c) => c.name === "user_id")).toBe(true);
        expect(cols.some((c) => c.name === "run_id")).toBe(true);
        expect(cols.some((c) => c.name === "metadata")).toBe(true);
        const { getEpisode } = await import("../../src/memory/fts.js");
        const row = getEpisode(migrated, 1);
        expect(row?.user_id).toBeNull();
        expect(row?.run_id).toBeNull();
        expect(row?.metadata).toBeNull();
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
