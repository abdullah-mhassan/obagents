import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { fs } from "../../src/utils/fs.js";
import { createAgent } from "../../src/vault/agent.js";
import { vaultGraph } from "../../src/vault/link-graph.js";

let tmpRoot: string;
let projectDir: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "obagents-lg-"));
  projectDir = join(tmpRoot, "project");
  overrideVaultRoot(tmpRoot);
  await fs.mkdir(projectDir, { recursive: true });
  // See tests/linkers/integration.test.ts for why this canonicalization is needed.
  projectDir = await realpath(projectDir);
  await createAgent("odba");
});

afterEach(async () => {
  overrideVaultRoot(null);
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe("link-graph ownership", () => {
  it("linkAgentToProject writes both sides of the edge", async () => {
    await vaultGraph.link("odba", ["cursor", "claude-code"], projectDir);

    expect(await vaultGraph.getProjectsForAgent("odba")).toContain(projectDir);
    expect(await vaultGraph.getTargetsForAgent("odba", projectDir)).toEqual(expect.arrayContaining(["cursor", "claude-code"]));
    expect(await vaultGraph.getAgentsForProject(projectDir)).toContain("odba");
  });

  it("unlinkAgentFromProject removes both sides", async () => {
    await vaultGraph.link("odba", ["cursor"], projectDir);
    await vaultGraph.unlink("odba", ["cursor"], projectDir);

    expect(await vaultGraph.getProjectsForAgent("odba")).not.toContain(projectDir);
    expect(await vaultGraph.getAgentsForProject(projectDir)).not.toContain("odba");
  });

  it("setProjectActiveAgent writes the active agent", async () => {
    await vaultGraph.link("odba", ["cursor"], projectDir);
    await vaultGraph.setActiveAgentForProject(projectDir, "odba");
    expect(await vaultGraph.getActiveAgentForProject(projectDir)).toBe("odba");

    await vaultGraph.setActiveAgentForProject(projectDir, undefined);
    expect(await vaultGraph.getActiveAgentForProject(projectDir)).toBeUndefined();
  });

  it("read queries default to empty for unknown inputs", async () => {
    expect(await vaultGraph.getProjectsForAgent("ghost")).toEqual([]);
    expect(await vaultGraph.getAgentsForProject("/no/such/project")).toEqual([]);
    expect(await vaultGraph.getTargetsForAgent("ghost", projectDir)).toEqual([]);
  });

  it("updateLinkState atomically updates Registry, Agent Metadata, and Project Config", async () => {
    const { readRegistry } = await import("../../src/vault/registry.js");
    const { getAgentMeta } = await import("../../src/vault/metadata.js");
    const { getProjectConfig } = await import("../../src/vault/project.js");

    await vaultGraph.updateLinkState("odba", projectDir, ["cursor"], "link");

    const registry = await readRegistry();
    expect(registry.agents["odba"]?.targets).toContain("cursor");

    const meta = await getAgentMeta("odba");
    expect(meta?.links).toHaveLength(1);
    expect(meta?.links[0]?.targets).toEqual(["cursor"]);

    const config = await getProjectConfig(projectDir);
    expect(config.linkedAgents).toContain("odba");

    await vaultGraph.updateLinkState("odba", projectDir, ["cursor"], "unlink");

    const registryAfter = await readRegistry();
    expect(registryAfter.agents["odba"]?.targets).not.toContain("cursor");

    const metaAfter = await getAgentMeta("odba");
    expect(metaAfter?.links).toHaveLength(0);

    const configAfter = await getProjectConfig(projectDir);
    expect(configAfter.linkedAgents).not.toContain("odba");
  });

  it("updateLinkState rolls back project config and agent meta when registry write fails", async () => {
    const { vi } = await import("vitest");
    const registryModule = await import("../../src/vault/registry.js");
    const { getProjectConfig } = await import("../../src/vault/project.js");
    const { getAgentMeta } = await import("../../src/vault/metadata.js");

    const spy = vi.spyOn(registryModule, "updateRegistry").mockRejectedValueOnce(new Error("Registry Write Failure"));

    await expect(
      vaultGraph.updateLinkState("odba", projectDir, ["cursor"], "link")
    ).rejects.toThrow("Registry Write Failure");

    const config = await getProjectConfig(projectDir);
    expect(config.linkedAgents).not.toContain("odba");

    const meta = await getAgentMeta("odba");
    expect(meta?.links).toHaveLength(0);

    spy.mockRestore();
  });

  it("updateLinkState safely executes rollback when failure occurs before state capture", async () => {
    const { vi } = await import("vitest");
    const projectModule = await import("../../src/vault/project.js");

    const spy = vi.spyOn(projectModule.projectVault, "updateProjectConfig").mockRejectedValueOnce(new Error("Project Lock Error"));

    await expect(
      vaultGraph.updateLinkState("odba", projectDir, ["cursor"], "link")
    ).rejects.toThrow("Project Lock Error");

    spy.mockRestore();
  });
});

describe("link-graph transactions and repair", () => {
  it("a crash between store writes is detectable and repairable by one command", async () => {
    const journal = await import("../../src/vault/link-journal.js");
    const { projectVault } = await import("../../src/vault/project.js");
    const doctor = await import("../../src/vault/doctor.js");
    const { readRegistry } = await import("../../src/vault/registry.js");

    // Simulate SIGKILL after the first store of a link: the intent record and
    // the Project Config were written; Agent Metadata and Registry were not.
    await journal.writeLinkIntent({
      agentName: "odba",
      projectDir,
      targets: ["cursor"],
      action: "link",
    });
    await projectVault.updateProjectConfig(projectDir, (config) => ({
      ...config,
      linkedAgents: [...new Set([...config.linkedAgents, "odba"])],
      activeAgent: config.activeAgent ?? "odba",
    }));

    const before = await doctor.checkLinkGraph({ projectDir });
    expect(before.clean).toBe(false);
    expect(before.findings.some((f) => f.kind === "unfinished-intent")).toBe(true);

    const repair = await doctor.repairLinkGraph({ projectDir });
    expect(repair.after.clean).toBe(true);

    expect(await vaultGraph.getAgentsForProject(projectDir)).toContain("odba");
    expect(await vaultGraph.getTargetsForAgent("odba", projectDir)).toEqual(["cursor"]);
    expect((await readRegistry()).agents["odba"]?.targets).toContain("cursor");
    expect(await journal.readLinkIntent()).toBeNull();
  });

  it("an interrupted unlink rolls forward instead of resurrecting the edge", async () => {
    const journal = await import("../../src/vault/link-journal.js");
    const { updateAgentMeta } = await import("../../src/vault/metadata.js");
    const doctor = await import("../../src/vault/doctor.js");

    await vaultGraph.link("odba", ["cursor"], projectDir);

    // Simulate SIGKILL after the first store of an unlink: the intent record
    // and the Agent Metadata drop were written; the Project Config still lists
    // the agent. Repair must complete the removal, not re-add the edge.
    await journal.writeLinkIntent({
      agentName: "odba",
      projectDir,
      targets: ["cursor"],
      action: "unlink",
    });
    await updateAgentMeta("odba", (meta) => ({
      ...meta,
      links: meta.links.filter((l) => l.projectDir !== projectDir),
    }));

    const before = await doctor.checkLinkGraph({ projectDir });
    expect(before.clean).toBe(false);
    expect(before.findings.some((f) => f.kind === "unfinished-intent")).toBe(true);

    const repair = await doctor.repairLinkGraph({ projectDir });
    expect(repair.after.clean).toBe(true);
    expect(await vaultGraph.getAgentsForProject(projectDir)).not.toContain("odba");
    expect(await vaultGraph.getTargetsForAgent("odba", projectDir)).toEqual([]);
    expect(await journal.readLinkIntent()).toBeNull();
  });

  it("rollback refuses to clobber a store changed concurrently", async () => {
    const { vi } = await import("vitest");
    const registryModule = await import("../../src/vault/registry.js");
    const { projectVault } = await import("../../src/vault/project.js");
    const doctor = await import("../../src/vault/doctor.js");

    await createAgent("ada");
    await vaultGraph.link("odba", ["cursor"], projectDir);

    const spy = vi.spyOn(registryModule, "updateRegistry").mockImplementationOnce(async () => {
      // A second process lands a write between our stores, then our write fails.
      await projectVault.updateProjectConfig(projectDir, (config) => ({
        ...config,
        linkedAgents: [...new Set([...config.linkedAgents, "ada"])],
      }));
      throw new Error("Registry Write Failure");
    });

    await expect(
      vaultGraph.updateLinkState("odba", projectDir, ["copilot"], "link"),
    ).rejects.toThrow(/doctor --fix/);
    spy.mockRestore();

    // The concurrent writer's roster entry survived our rollback instead of
    // being last-writer-wins overwritten.
    expect(await vaultGraph.getAgentsForProject(projectDir)).toContain("ada");

    const before = await doctor.checkLinkGraph({ projectDir });
    expect(before.clean).toBe(false);

    const repair = await doctor.repairLinkGraph({ projectDir });
    expect(repair.after.clean).toBe(true);
    // The interrupted link rolls forward from the intent record, so odba keeps
    // both targets. The concurrent writer's project-only listing names an
    // agent with no agent-side edge and no recoverable targets: it is dropped
    // (a hollow empty-target edge would pass the check while sync sees zero
    // targets) instead of resurrected, so the operator re-links ada
    // explicitly.
    expect(await vaultGraph.getAgentsForProject(projectDir)).toEqual(["odba"]);
    expect(await vaultGraph.getAgentsForProject(projectDir)).not.toContain("ada");
    expect(await vaultGraph.getTargetsForAgent("odba", projectDir)).toEqual(
      expect.arrayContaining(["cursor", "copilot"]),
    );
  });

  it("two concurrent processes cannot permanently disagree", async () => {
    const { spawn } = await import("node:child_process");
    const { fileURLToPath, pathToFileURL } = await import("node:url");
    const { dirname, join, resolve } = await import("node:path");
    const doctor = await import("../../src/vault/doctor.js");
    const { readRegistry } = await import("../../src/vault/registry.js");

    await createAgent("ada");

    const testDir = dirname(fileURLToPath(import.meta.url));
    const srcDir = resolve(testDir, "../../src");
    const harnessDir = join(tmpRoot, ".test-harness");
    await fs.mkdir(harnessDir, { recursive: true });
    const hooksPath = join(harnessDir, "ts-hooks.mjs");
    const registerPath = join(harnessDir, "ts-register.mjs");
    const childPath = join(harnessDir, "link-child.mjs");
    await fs.writeFile(
      hooksPath,
      `import { existsSync } from "node:fs";\n` +
        `import { fileURLToPath } from "node:url";\n` +
        `export async function resolve(specifier, context, next) {\n` +
        `  try { return await next(specifier, context); }\n` +
        `  catch (err) {\n` +
        `    if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {\n` +
        `      const resolved = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);\n` +
        `      try { if (existsSync(fileURLToPath(resolved))) return { url: resolved.href, shortCircuit: true }; }\n` +
        `      catch { }\n` +
        `    }\n` +
        `    throw err;\n` +
        `  }\n` +
        `}\n`,
      "utf8",
    );
    await fs.writeFile(
      registerPath,
      `import { register } from "node:module";\nregister("./ts-hooks.mjs", import.meta.url);\n`,
      "utf8",
    );
    await fs.writeFile(
      childPath,
      `import { linkGraph } from ${JSON.stringify(pathToFileURL(join(srcDir, "vault/link-graph.ts")).href)};\n` +
        `const [agent, targets, project] = process.argv.slice(2);\n` +
        `await linkGraph.link(agent, targets.split(","), project);\n`,
      "utf8",
    );

    const runChild = (agent: string, targets: string): Promise<{ code: number; stderr: string }> =>
      new Promise((done) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            "--import",
            registerPath,
            childPath,
            agent,
            targets,
            projectDir,
          ],
          { env: { ...process.env, OBAGENTS_VAULT_DIR: tmpRoot } },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("close", (code) => done({ code: code ?? -1, stderr }));
        child.on("error", (err) => done({ code: -1, stderr: String(err) }));
      });

    const [first, second] = await Promise.all([
      runChild("odba", "cursor"),
      runChild("ada", "copilot"),
    ]);
    expect(`${first.code} ${first.stderr}`).toBe("0 ");
    expect(`${second.code} ${second.stderr}`).toBe("0 ");

    expect(await vaultGraph.getAgentsForProject(projectDir)).toEqual(
      expect.arrayContaining(["odba", "ada"]),
    );
    expect(await vaultGraph.getTargetsForAgent("odba", projectDir)).toEqual(["cursor"]);
    expect(await vaultGraph.getTargetsForAgent("ada", projectDir)).toEqual(["copilot"]);
    const registry = await readRegistry();
    expect(registry.agents["odba"]?.targets).toEqual(["cursor"]);
    expect(registry.agents["ada"]?.targets).toEqual(["copilot"]);
    expect((await doctor.checkLinkGraph({ projectDir })).clean).toBe(true);
  }, 60000);

  it("doctor reports clean after a normal link and repairs one command-level divergence", async () => {
    const doctor = await import("../../src/vault/doctor.js");
    const { projectVault } = await import("../../src/vault/project.js");
    const { createDoctorCommand } = await import("../../src/commands/doctor.js");

    await vaultGraph.link("odba", ["cursor"], projectDir);
    expect((await doctor.checkLinkGraph({ projectDir })).clean).toBe(true);
    expect(createDoctorCommand().helpInformation()).toContain("--fix");

    // A hand-edited Project Config claims an agent that owns no vault state.
    await projectVault.updateProjectConfig(projectDir, (config) => ({
      ...config,
      linkedAgents: [...config.linkedAgents, "ghost"],
    }));
    expect((await doctor.checkLinkGraph({ projectDir })).clean).toBe(false);

    // One command repairs it.
    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      await createDoctorCommand().parseAsync(["--fix", "-p", projectDir], { from: "user" });
      expect(process.exitCode).toBe(0);
    } finally {
      process.exitCode = previousExitCode;
    }
    expect((await doctor.checkLinkGraph({ projectDir })).clean).toBe(true);
    expect(await vaultGraph.getAgentsForProject(projectDir)).not.toContain("ghost");
  });
});

