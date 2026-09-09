import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot, getAgentDir } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { openDatabase, getDbPath, type DatabaseType } from "../../src/memory/db.js";
import { recordMemoryEntry } from "../../src/memory/entry.js";
import { AgentMemoryVault } from "../../src/memory/vault.js";
import { rebuildJsonlFromDb, rebuildDbFromJsonl } from "../../src/memory/rebuild.js";
import { drainJsonlQueue } from "../../src/memory/jsonl.js";
import { registerTools } from "../../src/mcp/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

async function setupAgent(agentName: string): Promise<void> {
  const { existsSync } = await import("node:fs");
  if (!existsSync(getAgentDir(agentName))) {
    await createAgent(agentName);
  }
}

describe("Ticket 06: mirrored-flag dedup", () => {
  let tmpRoot: string;
  let db: DatabaseType;
  const agent = "mirrored-agent";

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), "obagents-mirrored-"));
    overrideVaultRoot(tmpRoot);
    await createAgent(agent);
    db = openDatabase({ agentName: "test", inMemory: true });
  });

  afterEach(async () => {
    db.close();
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("a) fresh write with prose append is excluded by unmirroredOnly, visible by default", async () => {
    const res = await recordMemoryEntry(agent, "decision", "mirrored fresh fact quokka", { db });
    expect(res.memoryAppended).toBe(true);

    const vault = new AgentMemoryVault(agent, { db });
    try {
      // Default search sees it (write-then-read through consult seam).
      expect(vault.search("quokka", {}).some((h) => h.id === res.entryId)).toBe(true);
      // A caller that already holds the prose asks for the remainder only.
      expect(vault.search("quokka", { unmirroredOnly: true }).some((h) => h.id === res.entryId)).toBe(false);

      expect((await vault.consult("quokka", {})).results.some((h) => h.id === res.entryId)).toBe(true);
      expect((await vault.consult("quokka", { unmirroredOnly: true })).results.some((h) => h.id === res.entryId)).toBe(false);
    } finally {
      vault.close();
    }
  });

  it("b) char-limit skipped write still surfaces under unmirroredOnly", async () => {
    // Fill MEMORY.md through the writer seam only (no direct file writes):
    // distinct summaries so DB dedup never hits; long padding so the
    // 2,500-char prose cap trips after a handful of appends.
    let skipped: Awaited<ReturnType<typeof recordMemoryEntry>> | null = null;
    for (let i = 0; i < 30; i++) {
      const r = await recordMemoryEntry(agent, "decision", `filler entry number ${i} ${"p".repeat(200)}`, { db });
      if (r.memorySkipped === "char-limit") {
        skipped = r;
        break;
      }
    }
    // Sanity: the filler loop must actually trip the cap, otherwise the test
    // below would pass vacuously.
    expect(skipped).not.toBeNull();

    const res = await recordMemoryEntry(agent, "decision", "char-limit skipped fact zebra", { db });
    expect(res.memoryAppended).toBe(false);
    expect(res.memorySkipped).toBe("char-limit");

    const vault = new AgentMemoryVault(agent, { db });
    try {
      // Skipped stays unmarked so it still surfaces under unmirroredOnly.
      expect(vault.search("zebra", { unmirroredOnly: true }).some((h) => h.id === res.entryId)).toBe(true);
      expect(vault.search("zebra", {}).some((h) => h.id === res.entryId)).toBe(true);
    } finally {
      vault.close();
    }
  });

  it("c) direct-add (unknown flag) rows stay visible under unmirroredOnly", async () => {
    // Episodes written outside the Deep Writer (tool-call/skill/consolidation
    // paths go through addEpisode directly) land as unknown and must never be
    // silently hidden by the new filter.
    const vault = new AgentMemoryVault(agent, { db });
    try {
      const ep = vault.addEpisode({ source: "skill", content: "unknown-flag wisdom walrus mango", tags: ["skill", "walrus"] });
      expect(vault.search("walrus", {}).some((h) => h.id === ep.id)).toBe(true);
      expect(vault.search("walrus", { unmirroredOnly: true }).some((h) => h.id === ep.id)).toBe(true);
    } finally {
      vault.close();
    }
  });

  it("d) default search order byte-identical with flag off", async () => {
    const ids: number[] = [];
    for (const summary of [
      "byte-identical alpha quokka",
      "byte-identical beta quokka",
      "byte-identical gamma quokka",
    ]) {
      const r = await recordMemoryEntry(agent, "decision", summary, { db });
      ids.push(r.entryId);
    }
    const vault = new AgentMemoryVault(agent, { db });
    try {
      const def = vault.search("quokka", {});
      const offExplicit = vault.search("quokka", { unmirroredOnly: false });
      const offUndefined = vault.search("quokka", { unmirroredOnly: undefined });
      expect(offExplicit.map((h) => h.id)).toEqual(def.map((h) => h.id));
      expect(offUndefined.map((h) => h.id)).toEqual(def.map((h) => h.id));
      for (const id of ids) {
        expect(def.some((h) => h.id === id)).toBe(true);
      }
    } finally {
      vault.close();
    }
  });

  it("e) archived/superseded exclusion unchanged in both modes", async () => {
    const original = await recordMemoryEntry(agent, "decision", "superseded original zebra", { db });
    const revision = await recordMemoryEntry(agent, "decision", "replacement zebra", {
      db,
      supersedes: original.entryId,
    });

    const vault = new AgentMemoryVault(agent, { db });
    try {
      const def = await vault.consult("zebra", {});
      expect(def.results.some((h) => h.id === original.entryId)).toBe(false);
      expect(def.results.some((h) => h.id === revision.entryId)).toBe(true);

      const unm = await vault.consult("zebra", { unmirroredOnly: true });
      expect(unm.results.some((h) => h.id === original.entryId)).toBe(false);
      expect(unm.results.some((h) => h.id === revision.entryId)).toBe(false);
    } finally {
      vault.close();
    }
  });

  it("f) fallbackRecent respects unmirroredOnly and keeps honest labels", async () => {
    await recordMemoryEntry(agent, "decision", "mirrored fallback alpha", { db });

    const vault = new AgentMemoryVault(agent, { db });
    try {
      const def = await vault.consult("zzz-no-match-at-all", {});
      expect(def.results.length).toBeGreaterThan(0);
      expect(def.fallbackUsed).toBe(true);

      const unm = await vault.consult("zzz-no-match-at-all", { unmirroredOnly: true });
      expect(unm.results.length).toBe(0);
      expect(unm.fallbackUsed).toBeFalsy();
    } finally {
      vault.close();
    }
  });

  it("g) JSONL + rebuild round-trip preserves the flag", async () => {
    const fileAgent = "mirrored-file-agent";
    await setupAgent(fileAgent);
    const dbPath = getDbPath(fileAgent);
    const fileDb = openDatabase({ agentName: fileAgent, path: dbPath });
    try {
      const r1 = await recordMemoryEntry(fileAgent, "decision", "file-backed mirrored fact", {
        db: fileDb,
      });
      expect(r1.memoryAppended).toBe(true);
      await drainJsonlQueue(fileAgent);

      const count = await rebuildJsonlFromDb(fileAgent, { db: fileDb });
      expect(count).toBeGreaterThanOrEqual(1);
      await drainJsonlQueue(fileAgent);
    } finally {
      fileDb.close();
    }

    const restored = rebuildDbFromJsonl(fileAgent, { dbPath });
    expect(restored).toBeGreaterThanOrEqual(1);

    const reopened = openDatabase({ agentName: fileAgent, path: dbPath });
    try {
      const vault = new AgentMemoryVault(fileAgent, { db: reopened });
      try {
        // Flag survived the round-trip: visible by default, excluded by the
        // unmirrored remainder filter.
        expect(vault.search("file-backed", {}).length).toBeGreaterThanOrEqual(1);
        expect(vault.search("file-backed", { unmirroredOnly: true }).length).toBe(0);
      } finally {
        vault.close();
      }
    } finally {
      reopened.close();
    }
  });

  it("h) MCP search_history and consult_agent passthrough unmirroredOnly", async () => {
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

    await recordMemoryEntry(agent, "decision", "mcp passthrough capybara note", { db });

    const found = parse(
      await tools.get("search_history")!.handler({ query: "capybara" }),
    ) as { results: Array<{ content: string }> };
    expect(found.results.some((r) => r.content.includes("capybara"))).toBe(true);

    const filtered = parse(
      await tools.get("search_history")!.handler({ query: "capybara", unmirroredOnly: true }),
    ) as { results: Array<{ content: string }> };
    expect(filtered.results.some((r) => r.content.includes("capybara"))).toBe(false);

    const consulted = parse(
      await tools.get("consult_agent")!.handler({ targetAgent: agent, query: "capybara" }),
    ) as { results: Array<{ content: string }> };
    expect(consulted.results.some((r) => r.content.includes("capybara"))).toBe(true);

    const consultedFiltered = parse(
      await tools.get("consult_agent")!.handler({ targetAgent: agent, query: "capybara", unmirroredOnly: true }),
    ) as { results: Array<{ content: string }> };
    expect(consultedFiltered.results.some((r) => r.content.includes("capybara"))).toBe(false);
  });

  it("i) prose-duplicate skipped write still surfaces under unmirroredOnly", async () => {
    // Same bullet text under a different user scope: DB dedup misses
    // (different user dimension) but the MEMORY.md bullet already exists, so
    // the second write reports memorySkipped='duplicate' and stays unmarked.
    const first = await recordMemoryEntry(agent, "decision", "duplicate prose fact pangolin", {
      db,
      userId: "alice",
    });
    expect(first.memoryAppended).toBe(true);

    const second = await recordMemoryEntry(agent, "decision", "duplicate prose fact pangolin", {
      db,
      userId: "bob",
    });
    expect(second.memoryAppended).toBe(false);
    expect(second.memorySkipped).toBe("duplicate");

    const vault = new AgentMemoryVault(agent, { db });
    try {
      // Bob's unmirrored row surfaces under the remainder filter; Alice's
      // mirrored row does not.
      expect(
        vault.search("pangolin", { userId: "bob", unmirroredOnly: true }).some((h) => h.id === second.entryId),
      ).toBe(true);
      expect(
        vault.search("pangolin", { userId: "alice", unmirroredOnly: true }).some((h) => h.id === first.entryId),
      ).toBe(false);
      // Both visible by default under their own scopes.
      expect(vault.search("pangolin", { userId: "bob" }).some((h) => h.id === second.entryId)).toBe(true);
      expect(vault.search("pangolin", { userId: "alice" }).some((h) => h.id === first.entryId)).toBe(true);
    } finally {
      vault.close();
    }
  });
});
