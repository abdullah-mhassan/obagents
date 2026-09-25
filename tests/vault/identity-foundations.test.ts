// Ticket 01 (shared identity foundations): regression tests at the highest
// existing seams — MemoryFileSystem + overrideVaultRoot for Registry/name
// behavior, real temp dirs for symlink convergence, and the Commander seam
// for consistent empty `--project` rejection.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, realpath, symlink, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { canonicalizePath } from "../../src/utils/canonicalize-path.mjs";
import { isSafeAgentName, overrideVaultRoot } from "../../src/utils/paths.js";
import { projectVault } from "../../src/vault/project.js";
import { agentExists, createAgent, listAgents, validateAgentName } from "../../src/vault/agent.js";
import { useMemoryFileSystem, useNodeFileSystem } from "../../src/utils/fs.js";
import { createLinkCommand } from "../../src/commands/link.js";
import { createUnlinkCommand } from "../../src/commands/unlink.js";
import { createDiffCommand } from "../../src/commands/diff.js";
import { createGatewayCommand } from "../../src/commands/gateway.js";

describe("canonicalizePath (shared path identity)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "obagents-canon-")));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("is identity for an existing plain path", async () => {
    const dir = join(tmpRoot, "real");
    await mkdir(dir, { recursive: true });
    expect(canonicalizePath(dir)).toBe(await realpath(dir));
  });

  it("resolves a not-yet-created leaf via its nearest existing parent", () => {
    const existing = join(tmpRoot, "real");
    // `existing` itself does not exist: the nearest existing parent is tmpRoot.
    expect(canonicalizePath(join(existing, "missing", "leaf"))).toBe(join(tmpRoot, "real", "missing", "leaf"));
  });

  it("converges a symlinked directory and its missing leaves with the target", async () => {
    const target = join(tmpRoot, "real");
    await mkdir(target, { recursive: true });
    const link = join(tmpRoot, "link");
    try {
      await symlink(target, link);
    } catch {
      return; // Symlinks unavailable in this environment; skip gracefully.
    }
    const realTarget = await realpath(target);
    expect(canonicalizePath(link)).toBe(realTarget);
    expect(canonicalizePath(join(link, "missing-leaf"))).toBe(join(realTarget, "missing-leaf"));
    expect(canonicalizePath(join(link, "missing", "deep", "leaf"))).toBe(join(realTarget, "missing", "deep", "leaf"));
  });

  it("rejects empty input instead of minting the cwd scope", () => {
    expect(() => canonicalizePath("")).toThrow(/non-empty/);
    expect(() => canonicalizePath("   ")).toThrow(/non-empty/);
  });

  it("fails closed when a parent segment is a file (ENOTDIR), never a lexical scope", async () => {
    const file = join(tmpRoot, "just-a-file");
    await writeFile(file, "x");
    expect(() => canonicalizePath(join(file, "leaf"))).toThrow();
  });
});

describe("ProjectVault canonical identity", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "obagents-projident-")));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function makeProject(): Promise<string> {
    const root = join(tmpRoot, "proj");
    await mkdir(join(root, "sub"), { recursive: true });
    await writeFile(join(root, ".obagents-project.json"), JSON.stringify({ linkedAgents: [] }));
    return root;
  }

  it("a subdirectory resolves to its ancestor root, never a duplicate scope", async () => {
    const root = await makeProject();
    const realRoot = await realpath(root);
    expect(projectVault.resolveCanonicalProjectDir(join(root, "sub"))).toBe(realRoot);
    expect(projectVault.findProjectRoot(join(root, "sub"))).toBe(realRoot);
  });

  it("a symlinked subdirectory discovers the realpath root", async () => {
    const root = await makeProject();
    const realRoot = await realpath(root);
    const link = join(tmpRoot, "proj-link");
    try {
      await symlink(root, link);
    } catch {
      return;
    }
    expect(projectVault.resolveCanonicalProjectDir(link)).toBe(realRoot);
    expect(projectVault.findProjectRoot(link)).toBe(realRoot);
  });

  it("a not-yet-created leaf inside a project still matches the project identity", async () => {
    const root = await makeProject();
    const realRoot = await realpath(root);
    expect(projectVault.resolveCanonicalProjectDir(join(root, "not-yet-created"))).toBe(realRoot);
    expect(projectVault.normalizeProjectPath(join(root, "not-yet-created"))).toBe(join(realRoot, "not-yet-created"));
  });

  it("a not-yet-created nested path under a symlinked spelling still matches the project identity", async () => {
    const root = await makeProject();
    const realRoot = await realpath(root);
    const link = join(tmpRoot, "proj-link");
    try {
      await symlink(root, link);
    } catch {
      return;
    }
    // Neither intermediate directory exists: a lexical fallback would keep
    // the symlinked spelling and mint a duplicate scope. The nearest
    // existing parent (the symlinked project root) must resolve first.
    expect(projectVault.resolveCanonicalProjectDir(join(link, "missing-mid", "leaf"))).toBe(realRoot);
    expect(projectVault.normalizeProjectPath(join(link, "missing-mid", "leaf"))).toBe(
      projectVault.normalizeProjectPath(join(root, "missing-mid", "leaf")),
    );
  });

  it("missing-intermediate and symlinked spellings hash to one Project Tag", async () => {
    const root = await makeProject();
    const link = join(tmpRoot, "proj-link");
    try {
      await symlink(root, link);
    } catch {
      return;
    }
    const direct = projectVault.getProjectHash(root);
    const viaLink = projectVault.getProjectHash(link);
    const viaMissingMid = projectVault.getProjectHash(join(link, "missing-mid", "leaf"));
    const viaMissingMidDirect = projectVault.getProjectHash(join(root, "missing-mid", "leaf"));
    expect(viaLink).toBe(direct);
    expect(viaMissingMid).toBe(viaMissingMidDirect);
  });
});

describe("Agent-name predicate (single source of truth)", () => {
  beforeEach(() => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
  });

  it("accepts storable names and rejects traversal, empty, and separator shapes", () => {
    expect(isSafeAgentName("odba")).toBe(true);
    expect(isSafeAgentName("agent-1_b")).toBe(true);
    expect(isSafeAgentName("Agent-1_b")).toBe(false);
    expect(isSafeAgentName("toString")).toBe(false);
    expect(isSafeAgentName("__proto__")).toBe(false);
    expect(isSafeAgentName("")).toBe(false);
    expect(isSafeAgentName("../evil")).toBe(false);
    expect(isSafeAgentName("a/b")).toBe(false);
    expect(isSafeAgentName("a b")).toBe(false);
    expect(isSafeAgentName(".hidden")).toBe(false);
    expect(isSafeAgentName("-leading-dash")).toBe(false);
    expect(isSafeAgentName(undefined)).toBe(false);
    expect(isSafeAgentName(null)).toBe(false);
    expect(isSafeAgentName(42)).toBe(false);
  });

  it("creation validation agrees with the storage guard (no later crash)", () => {
    expect(validateAgentName("ODBA")).toBe("odba");
    expect(() => validateAgentName("-leading-dash")).toThrow(/Invalid agent name/);
    expect(() => validateAgentName("../evil")).toThrow(/Invalid agent name/);
    expect(() => validateAgentName("")).toThrow(/Invalid agent name/);
  });

  it("boolean existence checks return false for invalid names instead of throwing", () => {
    expect(agentExists("../evil")).toBe(false);
    expect(agentExists("")).toBe(false);
    expect(agentExists("a/b")).toBe(false);
  });

  it("listing skips a poisoned Registry entry instead of aborting", async () => {
    await createAgent("healthy");
    const { fs } = await import("../../src/utils/fs.js");
    const { getRegistryPath } = await import("../../src/utils/paths.js");
    const raw = await fs.readFile(getRegistryPath(), "utf8");
    const registry = JSON.parse(raw);
    registry.agents["../evil"] = { createdAt: new Date().toISOString(), targets: [] };
    await fs.writeFile(getRegistryPath(), JSON.stringify(registry), "utf8");

    const agents = await listAgents();
    expect(agents.map((a) => a.name)).toEqual(["healthy"]);
  });

  it("doctor reports a poisoned entry as corrupt and repairs without aborting", async () => {
    await createAgent("healthy");
    const projectDir = "/virtual/poison-proj";
    const { vaultGraph } = await import("../../src/vault/link-graph.js");
    await vaultGraph.link("healthy", ["generic"], projectDir);
    const { fs } = await import("../../src/utils/fs.js");
    const { getRegistryPath } = await import("../../src/utils/paths.js");
    const raw = await fs.readFile(getRegistryPath(), "utf8");
    const registry = JSON.parse(raw);
    registry.agents["../evil"] = { createdAt: new Date().toISOString(), targets: [] };
    await fs.writeFile(getRegistryPath(), JSON.stringify(registry), "utf8");
    await projectVault.updateProjectConfig(projectDir, (config) => ({
      ...config,
      linkedAgents: [...config.linkedAgents, "../evil"],
    }));

    const doctor = await import("../../src/vault/doctor.js");
    const before = await doctor.checkLinkGraph({ projectDir });
    expect(before.clean).toBe(false);
    expect(before.findings.some((f) => f.kind === "corrupt-store" && (f.message.includes("../evil")))).toBe(true);

    const repair = await doctor.repairLinkGraph({ projectDir });
    expect(repair.after.clean).toBe(true);
    const config = await projectVault.getProjectConfig(projectDir);
    expect(config.linkedAgents).not.toContain("../evil");
    expect(config.linkedAgents).toContain("healthy");
    const { readRegistry } = await import("../../src/vault/registry.js");
    expect(Object.keys((await readRegistry()).agents)).not.toContain("../evil");
  });
});

describe("empty --project is rejected consistently", () => {
  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    await createAgent("dev-agent");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
  });

  async function runProgram(build: () => Command, args: string[]): Promise<number> {
    const program = new Command();
    program.exitOverride();
    program.addCommand(build());
    process.exitCode = 0;
    await program.parseAsync(args, { from: "user" });
    return process.exitCode ?? 0;
  }

  it("link --project '' fails fast", async () => {
    expect(await runProgram(createLinkCommand, ["link", "dev-agent", "--target", "generic", "--project", ""])).toBe(1);
  });

  it("unlink --project '' fails fast", async () => {
    expect(await runProgram(createUnlinkCommand, ["unlink", "dev-agent", "--target", "generic", "--project", ""])).toBe(1);
  });

  it("diff --project '' fails fast", async () => {
    expect(await runProgram(createDiffCommand, ["diff", "--project", ""])).toBe(1);
  });

  it("gateway install/status/uninstall --project '' fail fast", async () => {
    expect(await runProgram(createGatewayCommand, ["gateway", "install", "--project", ""])).toBe(1);
    expect(await runProgram(createGatewayCommand, ["gateway", "status", "--project", ""])).toBe(1);
    expect(await runProgram(createGatewayCommand, ["gateway", "uninstall", "--project", ""])).toBe(1);
  });
});
