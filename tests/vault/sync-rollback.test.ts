import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { VaultSyncEngine, RollbackFailedError } from "../../src/vault/sync.js";
import { TargetAdapterEngine } from "../../src/linker/engine.js";
import { LinkGraph } from "../../src/vault/link-graph.js";
import { useMemoryFileSystem, useNodeFileSystem, type MemoryFileSystem } from "../../src/utils/fs.js";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { logger } from "../../src/utils/logger.js";
import { createAgent } from "../../src/vault/agent.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

describe("VaultSyncEngine rollback failure error handling", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    useMemoryFileSystem();
    tmpRoot = await mkdtemp(join(tmpdir(), "obagents-sync-rollback-test-"));
    overrideVaultRoot(tmpRoot);
  });

  afterEach(async () => {
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("throws original error when link fails and rollback succeeds", async () => {
    await createAgent("my-agent");
    const mockTargetEngine = new TargetAdapterEngine();

    vi.spyOn(mockTargetEngine, "applyTargets").mockImplementation(async (_name, _dir, targets) => {
      if (targets[0] === "opencode") {
        throw new Error("Opencode application failed");
      }
      return [{ target: targets[0]!, key: targets[0]!, result: { action: "created", filePath: "/mock" } }];
    });

    const mockRemove = vi.spyOn(mockTargetEngine, "removeTargets").mockResolvedValue([]);

    const mockGraph = new LinkGraph();
    const syncEngine = new VaultSyncEngine(mockTargetEngine, mockGraph);

    await expect(
      syncEngine.linkAgent("my-agent", {
        targets: ["cursor", "opencode"],
        projectDir: tmpRoot,
      }),
    ).rejects.toThrow("Opencode application failed");

    // Rollback must include the in-flight target (the one whose apply
    // partially wrote before throwing) alongside the already-applied ones.
    expect(mockRemove).toHaveBeenCalledWith("my-agent", tmpRoot, ["cursor", "opencode"], { dryRun: false });
  });

  it("rollback cleans a first-target failure that wrote content before throwing", async () => {
    await createAgent("my-agent");
    const mockTargetEngine = new TargetAdapterEngine();

    // The very first target fails AFTER doing a partial write (injected).
    const applySpy = vi
      .spyOn(mockTargetEngine, "applyTargets")
      .mockImplementation(async (_name, _dir, targets) => {
        if (targets[0] === "cursor") {
          const err = new Error("Cursor apply failed") as Error & { partialWrite?: boolean };
          err.partialWrite = true;
          throw err;
        }
        return [];
      });
    const mockRemove = vi.spyOn(mockTargetEngine, "removeTargets").mockResolvedValue([]);

    const mockGraph = new LinkGraph();
    const syncEngine = new VaultSyncEngine(mockTargetEngine, mockGraph);

    await expect(
      syncEngine.linkAgent("my-agent", {
        targets: ["cursor", "opencode"],
        projectDir: tmpRoot,
      }),
    ).rejects.toThrow("Cursor apply failed");

    // Even though nothing was applied before the failure, the in-flight key
    // is still handed to removal so its partial content gets cleaned up.
    expect(mockRemove).toHaveBeenCalledWith("my-agent", tmpRoot, ["cursor"], { dryRun: false });
    expect(applySpy).toHaveBeenCalledTimes(1);
  });

  it("throws RollbackFailedError with orphaned targets when both link and rollback fail", async () => {
    await createAgent("my-agent");
    const mockTargetEngine = new TargetAdapterEngine();

    vi.spyOn(mockTargetEngine, "applyTargets").mockImplementation(async (_name, _dir, targets) => {
      if (targets[0] === "opencode") {
        throw new Error("Opencode apply error");
      }
      return [{ target: targets[0]!, key: targets[0]!, result: { action: "created", filePath: "/mock" } }];
    });

    vi.spyOn(mockTargetEngine, "removeTargets").mockRejectedValue(new Error("Rollback remove error"));

    const mockGraph = new LinkGraph();
    const syncEngine = new VaultSyncEngine(mockTargetEngine, mockGraph);

    let caughtError: unknown;
    try {
      await syncEngine.linkAgent("my-agent", {
        targets: ["cursor", "opencode"],
        projectDir: tmpRoot,
      });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(RollbackFailedError);
    const rollbackErr = caughtError as RollbackFailedError;
    expect(rollbackErr.orphanedTargets).toEqual(["cursor", "opencode"]);
    expect(rollbackErr.projectDir).toBe(tmpRoot);
    expect(rollbackErr.originalError.message).toBe("Opencode apply error");
    expect(rollbackErr.message).toContain('Run "obagents unlink --target cursor,opencode"');
  });

  it("throws original error when unlink fails and recovery succeeds", async () => {
    await createAgent("my-agent");
    const mockTargetEngine = new TargetAdapterEngine();

    vi.spyOn(mockTargetEngine, "removeTargets").mockRejectedValue(new Error("Remove failed"));
    const mockApply = vi.spyOn(mockTargetEngine, "applyTargets").mockResolvedValue([
      { target: "cursor", key: "cursor", result: { action: "created", filePath: "/mock" } },
    ]);

    const mockGraph = new LinkGraph();
    const syncEngine = new VaultSyncEngine(mockTargetEngine, mockGraph);

    await expect(
      syncEngine.unlinkAgent("my-agent", {
        targets: ["cursor"],
        projectDir: tmpRoot,
      }),
    ).rejects.toThrow("Remove failed");

    // Recovery restores byte-identical pre-command content (the cursor file
    // did not exist before the run, so its absence is restored) instead of
    // re-applying fresh markers — the re-apply path stays untouched.
    expect(mockApply).not.toHaveBeenCalled();
  });

  it("throws RollbackFailedError with operation 'unlink' when both unlink and recovery fail", async () => {
    await createAgent("my-agent");
    const mockTargetEngine = new TargetAdapterEngine();

    vi.spyOn(mockTargetEngine, "removeTargets").mockRejectedValue(new Error("Remove failed"));
    vi.spyOn(mockTargetEngine, "applyTargets").mockRejectedValue(new Error("Recovery apply failed"));

    const mockGraph = new LinkGraph();
    const syncEngine = new VaultSyncEngine(mockTargetEngine, mockGraph);

    // The byte-restore path (rm of the never-existed file) is forced to fail
    // so the rollback itself fails and surfaces a RollbackFailedError.
    const { fs: fsSeam } = await import("../../src/utils/fs.js");
    const rmSpy = vi.spyOn(fsSeam, "rm").mockRejectedValue(new Error("Recovery rm failed"));

    let caughtError: unknown;
    try {
      await syncEngine.unlinkAgent("my-agent", {
        targets: ["cursor", "roo"],
        projectDir: tmpRoot,
      });
    } catch (err) {
      caughtError = err;
    } finally {
      rmSpy.mockRestore();
    }

    expect(caughtError).toBeInstanceOf(RollbackFailedError);
    const rollbackErr = caughtError as RollbackFailedError;
    expect(rollbackErr.operation).toBe("unlink");
    expect(rollbackErr.orphanedTargets).toEqual(["cursor", "roo"]);
    expect(rollbackErr.projectDir).toBe(tmpRoot);
    expect(rollbackErr.originalError.message).toBe("Remove failed");
    expect(rollbackErr.message).toContain("Unlink failed and automatic recovery also failed");
    expect(rollbackErr.message).toContain('obagents diff');
  });
});

describe("VaultSyncEngine preserves pre-existing targets on failure (real adapters)", () => {
  const PROJECT = "/virtual/rollback-project";
  const VAULT = "/virtual/rollback-vault";
  const GENERIC_FILE = join(PROJECT, "AGENT.md");
  const CURSOR_FILE = join(PROJECT, ".cursor/rules/obagents.mdc");

  let memFS: MemoryFileSystem;
  let engine: TargetAdapterEngine;
  let graph: LinkGraph;
  let sync: VaultSyncEngine;

  beforeEach(async () => {
    memFS = useMemoryFileSystem();
    overrideVaultRoot(VAULT);
    await memFS.mkdir(PROJECT);
    await createAgent("keep-agent");
    engine = new TargetAdapterEngine();
    graph = new LinkGraph();
    sync = new VaultSyncEngine(engine, graph);
    // Two stable links so roster/active state (and therefore rendered content)
    // is settled before the failing command runs.
    await sync.linkAgent("keep-agent", { targets: ["generic"], projectDir: PROJECT });
    await sync.linkAgent("keep-agent", { targets: ["generic"], projectDir: PROJECT });
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    vi.restoreAllMocks();
  });

  /** Make one adapter perform its real write, then throw (mid-apply failure). */
  function failOnceAfterRealWrite(key: "cursor" | "generic", message: string): void {
    const adapter = engine.getAdapter(key);
    if (!adapter) {
      throw new Error(`No adapter registered for target "${key}".`);
    }
    const originalApply = adapter.apply.bind(adapter);
    vi.spyOn(adapter, "apply").mockImplementationOnce(async (context, options) => {
      await originalApply(context, options);
      throw new Error(message);
    });
  }

  async function diffStatus(): Promise<string> {
    const rosterAgents = await graph.getAgentsForProject(PROJECT);
    const activeAgent = await graph.getActiveAgentForProject(PROJECT);
    const drift = await engine.diffTarget("keep-agent", PROJECT, "generic", {
      rosterAgents,
      activeAgent,
    });
    return drift.status;
  }

  it("a failing link leaves a previously linked target byte-identical and removes only the new target", async () => {
    const beforeBytes = await memFS.readFile(GENERIC_FILE);
    failOnceAfterRealWrite("cursor", "Cursor MCP registration failed: simulated");

    const warningSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});
    let caught: unknown;
    try {
      await sync.linkAgent("keep-agent", { targets: ["generic", "cursor"], projectDir: PROJECT });
    } catch (err) {
      caught = err;
    }
    const logged = warningSpy.mock.calls.map((call) => String(call[0])).join("\n");

    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(RollbackFailedError);
    expect((caught as Error).message).toContain("simulated");

    // Pre-existing wiring survives byte-identically; the new target is cleaned.
    expect(await memFS.readFile(GENERIC_FILE)).toBe(beforeBytes);
    expect(memFS.existsSync(CURSOR_FILE)).toBe(false);

    // Graph and filesystem agree: generic still linked, cursor never recorded.
    expect(await graph.getTargetsForAgent("keep-agent", PROJECT)).toEqual(["generic"]);
    expect(await diffStatus()).toBe("in-sync");

    // Partial failure is reported explicitly, not swallowed.
    expect(logged).toContain("Pre-existing Targets [generic]");
  });

  it("a failing re-apply of a pre-existing target restores its previous bytes instead of deleting it", async () => {
    const beforeBytes = await memFS.readFile(GENERIC_FILE);
    failOnceAfterRealWrite("generic", "Generic apply failed: simulated");
    vi.spyOn(logger, "warning").mockImplementation(() => {});

    let caught: unknown;
    try {
      await sync.linkAgent("keep-agent", { targets: ["generic"], projectDir: PROJECT });
    } catch (err) {
      caught = err;
    }

    expect(caught).not.toBeInstanceOf(RollbackFailedError);
    expect((caught as Error).message).toContain("simulated");
    expect(memFS.existsSync(GENERIC_FILE)).toBe(true);
    expect(await memFS.readFile(GENERIC_FILE)).toBe(beforeBytes);
    expect(await graph.getTargetsForAgent("keep-agent", PROJECT)).toEqual(["generic"]);
    expect(await diffStatus()).toBe("in-sync");
  });

  it("throws RollbackFailedError when restoring a pre-existing target fails", async () => {
    const adapter = engine.getAdapter("generic");
    if (!adapter) {
      throw new Error('No adapter registered for target "generic".');
    }
    vi.spyOn(adapter, "apply").mockImplementation(async () => {
      throw new Error("Generic apply failed: persistent");
    });
    // Fail restores of the target file only; all other writes (vault
    // bootstrap, metadata) still go through so the failure under test is the
    // rollback restore itself.
    const originalWriteFile = memFS.writeFile.bind(memFS);
    vi.spyOn(memFS, "writeFile").mockImplementation(async (path, data) => {
      if (path === GENERIC_FILE) {
        throw new Error("disk full");
      }
      return originalWriteFile(path, data);
    });

    let caught: unknown;
    try {
      await sync.linkAgent("keep-agent", { targets: ["generic"], projectDir: PROJECT });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(RollbackFailedError);
    const rollbackErr = caught as RollbackFailedError;
    expect(rollbackErr.orphanedTargets).toEqual(["generic"]);
    expect(rollbackErr.projectDir).toBe(resolve(PROJECT));
    expect(rollbackErr.originalError.message).toContain("persistent");
  });
});
