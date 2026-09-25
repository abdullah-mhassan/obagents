// Ticket 02: Hive trust + transactional safety regression tests.
// Engine seam: MemoryFileSystem + redirected Target paths (mirrors
// sync-rollback.test.ts). Active Layer seam: in-memory Episode store via
// registerTools capture (mirrors hive-normalization.test.ts).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { join } from "node:path";
import { mkdtemp, rm, realpath, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { VaultSyncEngine } from "../../src/vault/sync.js";
import { TargetAdapterEngine } from "../../src/linker/engine.js";
import { LinkGraph } from "../../src/vault/link-graph.js";
import { useMemoryFileSystem, useNodeFileSystem, type MemoryFileSystem } from "../../src/utils/fs.js";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { createAgent, agentExists } from "../../src/vault/agent.js";
import { openDatabase, type DatabaseType } from "../../src/memory/db.js";
import { registerTools } from "../../src/mcp/index.js";

const VAULT = "/virtual/hive-trust-vault";
const VAULT_DEL = "/virtual/hive-trust-del";
const VAULT_CRASH = "/virtual/hive-trust-crash";
const VAULT_SYNC = "/virtual/hive-trust-sync";
const VAULT_LOCK = "/virtual/hive-trust-lock";
const VAULT_TRACK = "/virtual/hive-trust-track";
const PROJ_A = "/virtual/hive-proj-a";
const PROJ_B = "/virtual/hive-proj-b";

describe("02: effective-project Roster guard (standalone)", () => {
  let tmpRoot: string;
  let db: DatabaseType;
  let dbOpen = false;

  function capture(projectDir?: string, servingAgent = "guard-member") {
    const server = new McpServer({ name: "test", version: "0.0.0" });
    const captured: Array<{ name: string; handler: (a: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }> }> = [];
    const orig = server.tool.bind(server);
    (server as unknown as { tool: (...a: never[]) => unknown }).tool = function (name, _d, _s, cb) {
      captured.push({ name: name as string, handler: async (a) => (await (cb as (x: unknown) => Promise<unknown>)(a)) as never });
      return orig(name as never, _d as never, _s as never, cb as never);
    };
    registerTools(server, servingAgent, { db, projectDir });
    return new Map(captured.map((t) => [t.name, t]));
  }

  beforeEach(async () => {
    tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "obagents-02-guard-")));
    overrideVaultRoot(tmpRoot);
    db = openDatabase({ agentName: "test", inMemory: true });
    dbOpen = true;
    await createAgent("guard-member");
    await createAgent("guard-outsider");
  });

  afterEach(async () => {
    if (dbOpen) { db.close(); dbOpen = false; }
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("per-call project override against a populated Roster is denied (update_state write)", async () => {
    const projEmpty = join(tmpRoot, "proj-empty");
    const projB = join(tmpRoot, "proj-b");
    await mkdir(projEmpty, { recursive: true });
    await mkdir(projB, { recursive: true });
    const { vaultGraph } = await import("../../src/vault/link-graph.js");
    await vaultGraph.link("guard-member", ["generic"], projB);
    // NOTE: guard-outsider is NOT linked anywhere; projB's roster is [member].

    // Standalone server serves an empty project (bootstrap-open); the caller
    // tries to write into projB (populated by member) via per-call project
    // override for an agent outside that roster. Must be denied: no write
    // escapes Scope Containment. Today the standalone guard checks only the
    // served project (empty -> allow), so this passes through.
    const tools = capture(projEmpty, "guard-member");
    const result = await tools.get("update_state")!.handler({
      type: "decision",
      summary: "sneaky write into foreign roster",
      project: projB,
      targetAgent: "guard-outsider",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("not linked");
  });

  it("per-call project override against a populated Roster is denied (read_state read)", async () => {
    const projEmpty = join(tmpRoot, "proj-empty2");
    const projB = join(tmpRoot, "proj-b2");
    await mkdir(projEmpty, { recursive: true });
    await mkdir(projB, { recursive: true });
    const { vaultGraph } = await import("../../src/vault/link-graph.js");
    await vaultGraph.link("guard-member", ["generic"], projB);

    const tools = capture(projEmpty, "guard-member");
    const result = await tools.get("read_state")!.handler({
      project: projB,
      targetAgent: "guard-outsider",
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("not linked");
  });
});

describe("02: activate holds whole-operation lock with byte-identical rollback", () => {
  let memFS: MemoryFileSystem;
  let engine: TargetAdapterEngine;
  let graph: LinkGraph;
  let sync: VaultSyncEngine;

  beforeEach(async () => {
    memFS = useMemoryFileSystem();
    overrideVaultRoot(VAULT);
    await memFS.mkdir(PROJ_A);
    await createAgent("act-alpha");
    await createAgent("act-beta");
    engine = new TargetAdapterEngine();
    graph = new LinkGraph();
    sync = new VaultSyncEngine(engine, graph);
    await sync.linkAgent("act-alpha", { targets: ["generic"], projectDir: PROJ_A });
    await sync.linkAgent("act-beta", { targets: ["generic"], projectDir: PROJ_A });
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    vi.restoreAllMocks();
  });

  it("concurrent activate vs link cannot interleave; files never stay flipped with stale metadata", async () => {
    // Widen the read-modify-write window so the two operations overlap
    // without the lock. With the whole-operation lock they serialize and
    // both blocks survive with agreeing metadata.
    const generic = engine.getAdapter("generic");
    const origApply = generic!.apply.bind(generic);
    let calls = 0;
    vi.spyOn(generic!, "apply").mockImplementation(async (ctx, opts) => {
      calls++;
      if (calls <= 2) await new Promise((d) => setTimeout(d, 50));
      return origApply(ctx, opts);
    });

    await Promise.all([
      sync.activateAgent("act-alpha", PROJ_A),
      sync.linkAgent("act-beta", { targets: ["generic"], projectDir: PROJ_A }),
    ]);

    const content = await memFS.readFile(join(PROJ_A, "AGENT.md"));
    expect(content).toContain('agent="act-alpha"');
    expect(content).toContain('agent="act-beta"');
    const { checkLinkGraph } = await import("../../src/vault/doctor.js");
    expect((await checkLinkGraph({ projectDir: PROJ_A })).clean).toBe(true);
    expect(await graph.getActiveAgentForProject(PROJ_A)).toBe("act-alpha");
  });

  it("failed activate rolls back target files byte-identically", async () => {
    await sync.activateAgent("act-alpha", PROJ_A);
    const before = await memFS.readFile(join(PROJ_A, "AGENT.md"));
    // Force the metadata commit to fail after file writes.
    const spy = vi.spyOn(graph, "setActiveAgentLocked").mockRejectedValueOnce(new Error("commit boom"));
    let caught: unknown;
    try {
      await sync.activateAgent("act-beta", PROJ_A);
    } catch (e) { caught = e; }
    spy.mockRestore();
    expect((caught as Error).message).toContain("commit boom");
    expect(await memFS.readFile(join(PROJ_A, "AGENT.md"))).toBe(before);
    expect(await graph.getActiveAgentForProject(PROJ_A)).toBe("act-alpha");
  });
});

describe("02: delete-between-check-and-lock never resurrects", () => {
  let memFS: MemoryFileSystem;
  let engine: TargetAdapterEngine;
  let graph: LinkGraph;
  let sync: VaultSyncEngine;

  beforeEach(async () => {
    memFS = useMemoryFileSystem();
    overrideVaultRoot(VAULT_DEL);
    await memFS.mkdir(PROJ_A);
    await createAgent("doomed");
    engine = new TargetAdapterEngine();
    graph = new LinkGraph();
    sync = new VaultSyncEngine(engine, graph);
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    vi.restoreAllMocks();
  });

  it("link fails instead of resurrecting empty metadata when the agent is deleted mid-flight", async () => {
    // MCP-mode target (cursor): roster-only content, no agent-existence
    // check in the content path, so only the in-lock graph guard can stop a
    // resurrection. (generic/passive would already throw via
    // compileAgentContext.)
    const adapter = engine.getAdapter("cursor")!;
    const origApply = adapter.apply.bind(adapter);
    vi.spyOn(adapter, "apply").mockImplementationOnce(async (ctx, opts) => {
      // Concurrent delete lands between pre-check and graph commit. Use
      // low-level removes (no operation lock) to avoid nesting the
      // whole-operation lock inside itself; the point is the vault state is
      // gone before the graph commit runs. Remove both the metadata file
      // (the in-lock liveness signal) and the directory (the existence
      // check): MemoryFileSystem.rm is exact-path only, unlike recursive
      // real-FS removes.
      const { getAgentDir, getAgentMetaPath } = await import("../../src/utils/paths.js");
      const { fs: fsSeam } = await import("../../src/utils/fs.js");
      await fsSeam.rm(getAgentMetaPath("doomed"), { force: true });
      await fsSeam.rm(getAgentDir("doomed"), { recursive: true, force: true });
      return origApply(ctx, opts);
    });
    let caught: unknown;
    try {
      await sync.linkAgent("doomed", { targets: ["cursor"], projectDir: PROJ_A });
    } catch (e) { caught = e; }
    expect(caught).toBeDefined();
    expect((caught as Error).message).toMatch(/does not exist|no longer|not linked/i);
    // No resurrection: no vault dir, no metadata edge, no roster entry.
    expect(agentExists("doomed")).toBe(false);
    expect(await graph.getTargetsForAgent("doomed", PROJ_A)).toEqual([]);
    expect(await graph.getAgentsForProject(PROJ_A)).not.toContain("doomed");
  });
});

describe("02: crash intent replay re-enforces Roster guard", () => {
  let memFS: MemoryFileSystem;

  beforeEach(async () => {
    memFS = useMemoryFileSystem();
    overrideVaultRoot(VAULT_CRASH);
    await memFS.mkdir(PROJ_A);
    await createAgent("roster-host");
    await createAgent("roster-outsider");
    const graph = new LinkGraph();
    await graph.link("roster-host", ["generic"], PROJ_A);
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    vi.restoreAllMocks();
  });

  it("replay with guard set does not silently extend a populated roster", async () => {
    const journal = await import("../../src/vault/link-journal.js");
    const doctor = await import("../../src/vault/doctor.js");
    const { projectVault } = await import("../../src/vault/project.js");
    // Crash between intent write and commit: intent carries guard denial
    // (no extendRoster consent), project side already lists the outsider.
    await journal.writeLinkIntent({
      agentName: "roster-outsider",
      projectDir: PROJ_A,
      targets: ["generic"],
      action: "link",
      options: { guardRoster: { extendRoster: false } },
    });
    await projectVault.updateProjectConfig(PROJ_A, (config) => ({
      ...config,
      linkedAgents: [...config.linkedAgents, "roster-outsider"],
    }));
    const repair = await doctor.repairLinkGraph({ projectDir: PROJ_A });
    expect(await projectVault.getProjectConfig(PROJ_A).then((c) => c.linkedAgents)).not.toContain("roster-outsider");
    expect(repair.after.clean).toBe(true);
  });

  it("idempotent relink of an existing member rolls forward despite others present", async () => {
    const journal = await import("../../src/vault/link-journal.js");
    const doctor = await import("../../src/vault/doctor.js");
    const { projectVault } = await import("../../src/vault/project.js");
    // roster-host is already a member; a crashed relink without fresh
    // consent must complete, not delete the valid pre-existing edge.
    await journal.writeLinkIntent({
      agentName: "roster-host",
      projectDir: PROJ_A,
      targets: ["generic"],
      action: "link",
      options: { guardRoster: { extendRoster: false, wasMember: true } },
    });
    const repair = await doctor.repairLinkGraph({ projectDir: PROJ_A });
    expect(await projectVault.getProjectConfig(PROJ_A).then((c) => c.linkedAgents)).toContain("roster-host");
    expect(repair.after.clean).toBe(true);
  });

  it("replay with an unreadable roster fails closed and keeps the intent", async () => {
    const journal = await import("../../src/vault/link-journal.js");
    const doctor = await import("../../src/vault/doctor.js");
    const { fs: fsSeam } = await import("../../src/utils/fs.js");
    await journal.writeLinkIntent({
      agentName: "roster-outsider",
      projectDir: PROJ_A,
      targets: ["generic"],
      action: "link",
      options: { guardRoster: { extendRoster: false } },
    });
    // Real corrupt Project Config (not a mock): both the pre-check report
    // and the replay roster read hit CorruptStoreError. checkLinkGraph
    // reports it; replay must fail closed and keep the intent for triage.
    const { join } = await import("node:path");
    await fsSeam.writeFile(join(PROJ_A, ".obagents-project.json"), "not-json{", "utf8");
    const repair = await doctor.repairLinkGraph({ projectDir: PROJ_A });
    expect(repair.fixed.join("\n")).toMatch(/manual triage/i);
    expect(await journal.readLinkIntent()).not.toBeNull();
  });

  it("replay never resurrects a deleted agent", async () => {
    const journal = await import("../../src/vault/link-journal.js");
    const doctor = await import("../../src/vault/doctor.js");
    const { projectVault } = await import("../../src/vault/project.js");
    const { getAgentMetaPath } = await import("../../src/utils/paths.js");
    const { fs: fsSeam } = await import("../../src/utils/fs.js");
    await journal.writeLinkIntent({
      agentName: "roster-outsider",
      projectDir: PROJ_A,
      targets: ["generic"],
      action: "link",
      options: { guardRoster: { extendRoster: true, wasMember: false } },
    });
    await fsSeam.rm(getAgentMetaPath("roster-outsider"), { force: true });
    const repair = await doctor.repairLinkGraph({ projectDir: PROJ_A });
    expect(repair.fixed.join("\n")).toMatch(/no longer exists|not resurrected/i);
    expect(await projectVault.getProjectConfig(PROJ_A).then((c) => c.linkedAgents)).not.toContain(
      "roster-outsider",
    );
  });
});

describe("02: sync all-failed surfaces error status", () => {
  let memFS: MemoryFileSystem;

  beforeEach(async () => {
    memFS = useMemoryFileSystem();
    overrideVaultRoot(VAULT_SYNC);
    await memFS.mkdir(PROJ_A);
    await memFS.mkdir(PROJ_B);
    await createAgent("sync-victim");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    vi.restoreAllMocks();
  });

  it("all projects failing is an error with diagnostics, not a clean no-targets", async () => {
    const engine = new TargetAdapterEngine();
    const graph = new LinkGraph();
    const sync = new VaultSyncEngine(engine, graph);
    await sync.linkAgent("sync-victim", { targets: ["generic"], projectDir: PROJ_A });
    await sync.linkAgent("sync-victim", { targets: ["generic"], projectDir: PROJ_B });
    vi.spyOn(engine, "applyTargets").mockRejectedValue(new Error("disk on fire"));
    // applyTarget is the seam linkAgent uses; ensure both spellings fail.
    vi.spyOn(engine, "applyTarget").mockRejectedValue(new Error("disk on fire"));
    const report = await sync.syncAgentAcrossProjects("sync-victim");
    expect(report.status).toBe("error");
    if (report.status === "error") {
      expect(report.errors.length).toBeGreaterThan(0);
      expect(JSON.stringify(report)).toContain("disk on fire");
    }
  });
});

describe("02: lock-free core closed to accidental callers", () => {
  let memFS: MemoryFileSystem;

  beforeEach(async () => {
    memFS = useMemoryFileSystem();
    overrideVaultRoot(VAULT_LOCK);
    await memFS.mkdir(PROJ_A);
    await createAgent("locked-agent");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
  });

  it("updateLinkStateLocked without the operation lock throws", async () => {
    const graph = new LinkGraph();
    await expect(graph.updateLinkStateLocked("locked-agent", PROJ_A, ["generic"], "link")).rejects.toThrow(/lock/i);
  });
});

describe("02: non-file Target effects tracked", () => {
  let memFS: MemoryFileSystem;

  beforeEach(async () => {
    memFS = useMemoryFileSystem();
    overrideVaultRoot(VAULT_TRACK);
    await memFS.mkdir(PROJ_A);
    await createAgent("track-agent");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    vi.restoreAllMocks();
  });

  it("link outcome warns when the target carries non-file side effects", async () => {
    const engine = new TargetAdapterEngine();
    const graph = new LinkGraph();
    const sync = new VaultSyncEngine(engine, graph);
    const outcome = await sync.linkAgent("track-agent", { targets: ["cursor"], projectDir: PROJ_A });
    expect(outcome.warnings.join("\n").toLowerCase()).toContain("mcp");
  });
});
