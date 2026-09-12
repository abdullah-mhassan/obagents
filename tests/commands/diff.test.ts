import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Command } from "commander";
import { useMemoryFileSystem, useNodeFileSystem } from "../../src/utils/fs.js";
import { createDiffCommand } from "../../src/commands/diff.js";
import { diffProject } from "../../src/linker/diff.js";
import { createAgent } from "../../src/vault/agent.js";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { projectVault } from "../../src/vault/project.js";
import { vaultSyncEngine } from "../../src/vault/sync.js";
import { logger } from "../../src/utils/logger.js";

describe("diff command help", () => {
  it("documents drift semantics, exit code, and the --fix contract", () => {
    const help = createDiffCommand().helpInformation();
    expect(help).toContain("drift");
    expect(help).toContain("in-sync");
    expect(help).toContain("out of sync");
    expect(help).toContain("--fix");
    expect(help).toContain("Re-link any drifted or missing targets");
  });
});

describe("diff command exit codes", () => {
  const projectDir = "/virtual/project";

  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    await createAgent("odba");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    vi.restoreAllMocks();
  });

  async function runDiff(args: string[]): Promise<number> {
    const program = new Command();
    program.exitOverride();
    program.addCommand(createDiffCommand());
    process.exitCode = 0;
    await program.parseAsync(args, { from: "user" });
    return process.exitCode ?? 0;
  }

  it("exits 0 when nothing is linked", async () => {
    expect(await runDiff(["diff", "--project", projectDir])).toBe(0);
  });

  it("exits 0 when linked targets are in sync", async () => {
    await vaultSyncEngine.linkAgent("odba", { targets: ["generic"], projectDir });
    expect(await runDiff(["diff", "--project", projectDir])).toBe(0);
  });

  it("exits 1 and names the repair command when the graph claims links nothing can inspect", async () => {
    // Project side claims the agent, but the agent side records no targets
    // for this project (the V5 split aftermath): nothing is inspectable.
    await projectVault.writeProjectConfig(projectDir, {
      linkedAgents: ["odba"],
      activeAgent: "odba",
    });
    const drift = await diffProject(projectDir);
    expect(drift.rosterAgents).toEqual(["odba"]);
    expect(drift.targets).toEqual([]);

    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const exitCode = await runDiff(["diff", "--project", projectDir]);
    expect(exitCode).toBe(1);
    expect(errorSpy).toHaveBeenCalledOnce();
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("obagents doctor --fix");
  });
});
