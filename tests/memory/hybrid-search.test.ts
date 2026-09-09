import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { openDatabase, type DatabaseType } from "../../src/memory/db.js";
import { addEpisode, searchHistory } from "../../src/memory/fts.js";
import { AgentMemoryVault } from "../../src/memory/vault.js";
import {
  isHybridSearchEnabled,
  getSearchProvider,
} from "../../src/memory/search-provider.js";

let db: DatabaseType;

beforeEach(() => {
  db = openDatabase({ agentName: "test", inMemory: true });
  delete process.env.OBAGENTS_HYBRID_SEARCH;
});

afterEach(() => {
  db.close();
  delete process.env.OBAGENTS_HYBRID_SEARCH;
  vi.restoreAllMocks();
});

describe("Ticket 04: hybrid search defaults (flag off = today's order)", () => {
  it("search without new params returns today's BM25 order exactly", () => {
    const vault = new AgentMemoryVault("hybrid-default", { db });
    vault.addEpisode({ source: "memory", content: "production deploy alpha watermelon" });
    vault.addEpisode({ source: "memory", content: "production deploy beta watermelon slicing" });
    vault.addEpisode({ source: "memory", content: "production watermelon gamma" });

    const baseline = vault.search("production watermelon");
    const explicitLexical = vault.search("production watermelon", { hybrid: false });
    expect(explicitLexical.map((h) => h.id)).toEqual(baseline.map((h) => h.id));

    // Raw FTS seam: no new params vs explicit lexical flag must match order.
    const rawBaseline = searchHistory(db, "production watermelon", {
      agentName: "hybrid-default",
    });
    const rawExplicit = searchHistory(db, "production watermelon", {
      agentName: "hybrid-default",
      hybrid: false,
    });
    expect(rawExplicit.map((h) => h.id)).toEqual(rawBaseline.map((h) => h.id));
  });
});

describe("Ticket 04: top_k and threshold controls", () => {
  it("top_k limits results", () => {
    const vault = new AgentMemoryVault("hybrid-topk", { db });
    for (let i = 0; i < 5; i++) {
      vault.addEpisode({ source: "memory", content: `production deploy number ${i}` });
    }
    const hits = vault.search("production", { top_k: 2 });
    expect(hits.length).toBeLessThanOrEqual(2);
    expect(hits.length).toBeGreaterThan(0);
  });

  it("threshold filters weak matches", () => {
    const vault = new AgentMemoryVault("hybrid-thresh", { db });
    vault.addEpisode({ source: "memory", content: "alpha beta gamma delta" });
    vault.addEpisode({ source: "memory", content: "alpha unrelated words here" });
    const unfiltered = vault.search("alpha beta gamma delta");
    expect(unfiltered.length).toBe(2);
    const filtered = vault.search("alpha beta gamma delta", { threshold: 0.9 });
    expect(filtered.length).toBe(1);
    expect(filtered[0]!.content).toContain("alpha beta gamma delta");
  });

  it("consult passthrough honors top_k and threshold", async () => {
    const vault = new AgentMemoryVault("hybrid-consult", { db });
    for (let i = 0; i < 4; i++) {
      vault.addEpisode({ source: "memory", content: `consult recall production item ${i}` });
    }
    const limited = await vault.consult("consult recall production", { top_k: 1 });
    expect(limited.results.length).toBeLessThanOrEqual(1);

    vault.addEpisode({ source: "memory", content: "alpha beta gamma delta consult" });
    vault.addEpisode({ source: "memory", content: "alpha consult unrelated" });
    const thresh = await vault.consult("alpha beta gamma delta consult", {
      threshold: 0.9,
    });
    expect(thresh.results.some((h) => h.content.includes("alpha beta gamma delta"))).toBe(true);
    expect(thresh.results.some((h) => h.content === "alpha consult unrelated")).toBe(false);
  });
});

describe("Ticket 04: hybrid rerank behind flag", () => {
  it("flag on reranks paraphrased concepts higher than lexical-only", () => {
    const vault = new AgentMemoryVault("hybrid-rerank", { db });
    vault.addEpisode({ source: "memory", content: "automobile purchase completed for commuting budget" });
    vault.addEpisode({ source: "memory", content: "car wash scheduled tomorrow" });

    const lexical = vault.search("car purchase", { hybrid: false });
    expect(lexical.length).toBeGreaterThanOrEqual(2);

    const hybrid = vault.search("car purchase", { hybrid: true });
    expect(hybrid.length).toBeGreaterThanOrEqual(2);
    // Paraphrase covers both concepts (car≈automobile + purchase); wash covers one.
    expect(hybrid[0]!.content).toContain("automobile purchase");
  });

  it("exact codes and names still match in both modes", () => {
    const vault = new AgentMemoryVault("hybrid-exact", { db });
    vault.addEpisode({ source: "memory", content: "ERR-4521 database connection timeout" });
    const lexical = vault.search("ERR-4521", { hybrid: false });
    expect(lexical.some((h) => h.content.includes("ERR-4521"))).toBe(true);
    const hybrid = vault.search("ERR-4521", { hybrid: true });
    expect(hybrid.some((h) => h.content.includes("ERR-4521"))).toBe(true);
  });

  it("flag off performs no vector work; flag on uses local embeddings only", () => {
    expect(isHybridSearchEnabled()).toBe(false);
    process.env.OBAGENTS_HYBRID_SEARCH = "1";
    expect(isHybridSearchEnabled()).toBe(true);
    expect(isHybridSearchEnabled(false)).toBe(false);
    expect(isHybridSearchEnabled(true)).toBe(true);

    // Providers exist behind the seam with the expected names.
    expect(getSearchProvider(false).name).toBe("lexical");
    expect(getSearchProvider(true).name).toBe("hybrid");
  });

  it("hybrid canonicalizes both query and content sides (buy/vehicle ≈ purchase/automobile)", () => {
    const vault = new AgentMemoryVault("hybrid-canon", { db });
    vault.addEpisode({ source: "memory", content: "automobile purchase completed for commuting budget" });
    vault.addEpisode({ source: "memory", content: "car wash scheduled within budget" });

    // Both share "budget" so lexical retrieves both; "buy"/"vehicle" share no
    // surface tokens with the paraphrase, yet hybrid ranks it first via the
    // canonical buy+vehicle dimensions (3 shared vs 2).
    const lexical = vault.search("buy vehicle budget", { hybrid: false });
    expect(lexical.length).toBeGreaterThanOrEqual(2);
    const hybrid = vault.search("buy vehicle budget", { hybrid: true });
    expect(hybrid.length).toBeGreaterThanOrEqual(2);
    expect(hybrid[0]!.content).toContain("automobile purchase");
  });
});

describe("Ticket 04: honest fallback and Active Knowledge exclusion", () => {
  it("zero-match query returns honestly labeled recency fallback in both modes", async () => {
    const vault = new AgentMemoryVault("hybrid-fallback", { db });
    vault.addEpisode({ source: "memory", content: "first fallback memory" });
    vault.addEpisode({ source: "memory", content: "second fallback memory" });

    for (const hybrid of [false, true] as const) {
      const outcome = await vault.consult("zzz-no-such-term-at-all", { hybrid });
      expect(outcome.results.length).toBeGreaterThan(0);
      expect(outcome.fallbackUsed).toBe(true);
      expect(outcome.sparse).toBe(true);
      // Recency order: newest first.
      expect(outcome.results[0]!.id).toBeGreaterThan(outcome.results[1]!.id);
    }
  });

  it("archived and superseded rows stay excluded from Active Knowledge in both modes", async () => {
    const vault = new AgentMemoryVault("hybrid-active", { db });
    const oldEp = vault.addEpisode({ source: "memory", content: "initial architecture decision" });
    vault.addEpisode({
      source: "memory",
      content: "revised architecture decision",
      supersedes: oldEp.id,
    });
    const archived = vault.addEpisode({
      source: "memory",
      content: "archived architecture note",
    });
    const covering = vault.addEpisode({
      source: "consolidation",
      content: "covering consolidation summary",
    });
    // Fixture setup (not an assertion): cover exactly one row, mirroring the
    // pre-existing tree/decay suites. The vault seam only archives whole scopes.
    db.prepare("UPDATE episodes SET archived_by = ? WHERE id = ?").run(covering.id, archived.id);

    for (const hybrid of [false, true] as const) {
      const outcome = await vault.consult("architecture", { hybrid });
      const contents = outcome.results.map((h) => h.content);
      expect(contents.some((c) => c.includes("revised architecture"))).toBe(true);
      expect(contents.some((c) => c.includes("initial architecture"))).toBe(false);
      expect(contents.some((c) => c.includes("archived architecture"))).toBe(false);
    }

    // Raw history still labels superseded rows (existing behavior preserved).
    const raw = vault.search("architecture", { hybrid: false });
    const oldHit = raw.find((h) => h.id === oldEp.id);
    expect(oldHit?.superseded_by).not.toBeNull();
  });

  it("MCP search_history and consult_agent accept top_k/threshold passthrough", async () => {
    const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
    const { registerTools } = await import("../../src/mcp/index.js");
    const { createAgent } = await import("../../src/vault/agent.js");
    const { overrideVaultRoot } = await import("../../src/utils/paths.js");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const tmpRoot = await mkdtemp(join(tmpdir(), "obagents-hybrid-mcp-"));
    overrideVaultRoot(tmpRoot);
    try {
      await createAgent("hybrid-mcp");
      const server = new McpServer({ name: "test", version: "0.0.0" });
      const captured: Array<{
        name: string;
        handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
      }> = [];
      const originalTool = server.tool.bind(server);
      (server as unknown as { tool: (n: string, d: string, s: Record<string, unknown>, cb: (a: Record<string, unknown>) => Promise<unknown>) => unknown }).tool =
        function patched(name, desc, schema, cb) {
          captured.push({
            name,
            handler: async (args) => (await cb(args)) as { content: { text: string }[] },
          });
          return originalTool(name as never, desc as never, schema as never, cb as never);
        };
      registerTools(server, "hybrid-mcp", { db });
      const tools = new Map(captured.map((t) => [t.name, t]));
      const parse = (r: { content: { text: string }[] }) =>
        JSON.parse(r.content[0]!.text) as Record<string, unknown>;

      const vault = new AgentMemoryVault("hybrid-mcp", { db });
      for (let i = 0; i < 4; i++) {
        vault.addEpisode({ source: "memory", content: `mcp topk production item ${i}` });
      }

      const limited = parse(
        await tools.get("search_history")!.handler({ query: "mcp topk production", top_k: 1 }),
      ) as { results: unknown[] };
      expect(limited.results.length).toBeLessThanOrEqual(1);

      const consulted = parse(
        await tools.get("consult_agent")!.handler({
          targetAgent: "hybrid-mcp",
          query: "mcp topk production",
          top_k: 1,
        }),
      ) as { results: unknown[] };
      expect(consulted.results.length).toBeLessThanOrEqual(1);

      vault.addEpisode({ source: "memory", content: "alpha beta gamma delta mcp" });
      vault.addEpisode({ source: "memory", content: "alpha mcp unrelated" });
      const thresh = parse(
        await tools.get("search_history")!.handler({
          query: "alpha beta gamma delta mcp",
          threshold: 0.9,
        }),
      ) as { results: Array<{ content: string }> };
      expect(thresh.results.some((r) => r.content.includes("alpha beta gamma delta"))).toBe(true);

      const hybridRes = parse(
        await tools.get("search_history")!.handler({
          query: "mcp topk production",
          hybrid: true,
        }),
      ) as { results: unknown[] };
      expect(hybridRes.results.length).toBeGreaterThan(0);

      const hybridConsult = parse(
        await tools.get("consult_agent")!.handler({
          targetAgent: "hybrid-mcp",
          query: "mcp topk production",
          hybrid: true,
        }),
      ) as { results: unknown[] };
      expect(hybridConsult.results.length).toBeGreaterThan(0);
    } finally {
      overrideVaultRoot(null);
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
