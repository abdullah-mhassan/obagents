import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";
import { useMemoryFileSystem, useNodeFileSystem, fs } from "../../src/utils/fs.js";
import { createAgent } from "../../src/vault/agent.js";
import { overrideVaultRoot, pathResolver } from "../../src/utils/paths.js";
import { vaultSyncEngine } from "../../src/vault/sync.js";
import { projectVault } from "../../src/vault/project.js";
import { updateAgentMeta } from "../../src/vault/metadata.js";
import { diffProject, fixDrift } from "../../src/linker/diff.js";
import { getAgentMcpConfig } from "../../src/linker/engine.js";
import { createDiffCommand } from "../../src/commands/diff.js";
import { logger } from "../../src/utils/logger.js";

const PROJECT = "/virtual/project";

async function runDiff(args: string[]): Promise<number> {
  const program = new Command();
  program.exitOverride();
  program.addCommand(createDiffCommand());
  process.exitCode = 0;
  await program.parseAsync(args, { from: "user" });
  return process.exitCode ?? 0;
}

describe("diff preserves both artifact and MCP status on parse failure", () => {
  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    pathResolver.setHomeDir("/virtual/home");
    await createAgent("odba");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    pathResolver.reset();
    vi.restoreAllMocks();
  });

  it("reports both the drifted content block and the corrupt MCP side for one target", async () => {
    await vaultSyncEngine.linkAgent("odba", { targets: ["cursor"], projectDir: PROJECT });
    // Drift the markdown artifact…
    const artifactPath = `${PROJECT}/.cursor/rules/obagents.mdc`;
    const tampered = (await fs.readFile(artifactPath, "utf8")).replaceAll("OB Agents", "OB Squad");
    await fs.writeFile(artifactPath, tampered, "utf8");
    // …and corrupt the MCP registration file.
    const mcpPath = pathResolver.getCursorMcpPath();
    await fs.writeFile(mcpPath, "{ corrupt json,,", "utf8");

    const { targets } = await diffProject(PROJECT);
    const cursor = targets.find((t) => t.key === "cursor");
    expect(cursor?.status).toBe("drifted");
    expect(cursor?.diff).toContain("Markdown drift");
    expect(cursor?.diff).toContain("failed to parse");
  });

  it("one unreadable MCP file never aborts the rest of the Project diff", async () => {
    await vaultSyncEngine.linkAgent("odba", { targets: ["cursor", "generic"], projectDir: PROJECT });
    // Drift the cursor artifact as well: the entry must carry BOTH the
    // artifact drift and the unreadable-MCP side, not mask one with the other.
    const artifactPath = `${PROJECT}/.cursor/rules/obagents.mdc`;
    const tampered = (await fs.readFile(artifactPath, "utf8")).replaceAll("OB Agents", "OB Squad");
    await fs.writeFile(artifactPath, tampered, "utf8");
    const mcpPath = pathResolver.getCursorMcpPath();
    const originalRead = fs.readFile;
    const spy = vi.spyOn(fs, "readFile").mockImplementation(((path: string, ...rest: unknown[]) => {
      if (path === mcpPath) {
        return Promise.reject(new Error("EACCES: permission denied marker-unreadable"));
      }
      return (originalRead as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFile);
    try {
      const { targets } = await diffProject(PROJECT);
      // Both targets still inspected: cursor reports the unreadable MCP side,
      // generic stays in sync.
      expect(targets.map((t) => t.key).sort()).toEqual(["cursor", "generic"]);
      const cursor = targets.find((t) => t.key === "cursor");
      expect(cursor?.status).toBe("drifted");
      expect(cursor?.diff).toContain("unreadable");
      expect(cursor?.diff).toContain("Markdown drift");
      expect(targets.find((t) => t.key === "generic")?.status).toBe("in-sync");
    } finally {
      spy.mockRestore();
    }
  });

  it("one failing artifact inspection never aborts the rest of the Project diff", async () => {
    await vaultSyncEngine.linkAgent("odba", { targets: ["cursor", "generic"], projectDir: PROJECT });
    const artifactPath = `${PROJECT}/AGENT.md`;
    const originalRead = fs.readFile;
    const spy = vi.spyOn(fs, "readFile").mockImplementation(((path: string, ...rest: unknown[]) => {
      if (path === artifactPath) {
        return Promise.reject(new Error("EIO: i/o error marker-artifact"));
      }
      return (originalRead as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFile);
    try {
      const { targets } = await diffProject(PROJECT);
      expect(targets.map((t) => t.key).sort()).toEqual(["cursor", "generic"]);
      expect(targets.find((t) => t.key === "generic")?.status).toBe("drifted");
      expect(targets.find((t) => t.key === "cursor")?.status).toBe("in-sync");
    } finally {
      spy.mockRestore();
    }
  });

  it("corrupt MCP config reports its side without masking the artifact side", async () => {
    // Cursor's MCP file is corrupt but the artifact is intact: the entry must
    // still surface the MCP parse failure (not a clean bill of health, and
    // not a masked artifact-only report).
    await vaultSyncEngine.linkAgent("odba", { targets: ["cursor"], projectDir: PROJECT });
    const mcpPath = pathResolver.getCursorMcpPath();
    const serverName = getAgentMcpConfig("odba", PROJECT).name!;
    await fs.writeFile(mcpPath, "{ corrupt json,,", "utf8");

    const { targets } = await diffProject(PROJECT);
    const cursor = targets.find((t) => t.key === "cursor");
    expect(cursor?.status).toBe("drifted");
    expect(cursor?.diff).toContain("failed to parse");
    expect(cursor?.diff).not.toContain(serverName + " is not registered");
  });
});

describe("diff --fix retry distinguishes empty-Roster clean from still-claimed drift", () => {
  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    pathResolver.setHomeDir("/virtual/home");
    await createAgent("odba");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    pathResolver.reset();
    vi.restoreAllMocks();
  });

  it("exits 0 when repair correctly prunes the Roster to empty", async () => {
    // Project side claims the agent, but the agent side records no targets:
    // nothing inspectable. Repair drops the ghost listing, so the retry is a
    // correctly pruned empty Roster — a clean no-links state.
    await projectVault.writeProjectConfig(PROJECT, {
      linkedAgents: ["odba"],
      activeAgent: "odba",
    });
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});
    try {
      const exitCode = await runDiff(["diff", "--project", PROJECT, "--fix"]);
      expect(exitCode).toBe(0);
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("No linked"));
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("exits 1 when the retry still claims linked agents", async () => {
    // Agent side holds an (empty-target) edge to the project while the
    // project side lists it: repair converges the edge, but no targets can
    // ever be inspected — the Roster stays claimed, so the retry fails loudly.
    await projectVault.writeProjectConfig(PROJECT, {
      linkedAgents: ["odba"],
      activeAgent: "odba",
    });
    await updateAgentMeta("odba", (current) => ({
      ...current,
      links: [...current.links, { projectDir: PROJECT, targets: [] }],
    }));
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const exitCode = await runDiff(["diff", "--project", PROJECT, "--fix"]);
      expect(exitCode).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("still claims linked agents"));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("fixDrift uses the canonical Project identity from a subdirectory spelling", async () => {
    await vaultSyncEngine.linkAgent("odba", { targets: ["generic"], projectDir: PROJECT });
    const subdir = `${PROJECT}/packages/app`;
    await fs.mkdir(subdir, { recursive: true });
    // A subdirectory spelling must converge on the ancestor root's state, not
    // seed a duplicate scope: the canonical diff is in sync.
    const drift = await diffProject(subdir);
    expect(drift.projectDir).toBe(PROJECT);
    const { fixed } = await fixDrift(subdir);
    expect(fixed).toHaveLength(0);
  });
});
