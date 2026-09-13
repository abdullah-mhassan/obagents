import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile, access, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createAgent } from "../../src/vault/agent.js";
import { compileAgent, compileAgentContext, compileRosterContext } from "../../src/vault/compiler.js";
import { ensureProjectMemoryExists } from "../../src/vault/project.js";
import { openDatabase } from "../../src/memory/db.js";
import { addEpisode } from "../../src/memory/fts.js";
import { overrideVaultRoot, pathResolver } from "../../src/utils/paths.js";
import { buildBlock, hasBlock, injectBlock, removeBlock, buildStartMarker, buildEndMarker, extractBlockContent } from "../../src/linker/blocks.js";
import { targetAdapterEngine } from "../../src/linker/engine.js";
import { getProjectMcpServerName } from "../../src/linker/mcp-naming.js";
import { createMapper } from "../../src/linker/mappers/base.js";
import { DESCRIPTORS } from "../../src/linker/mappers/declarations.js";
import { SUPPORTED_TARGETS } from "../../src/utils/constants.js";

function getMapper(key: string) {
  const descriptor = DESCRIPTORS.find((d) => d.key === key);
  return descriptor ? createMapper(descriptor) : undefined;
}

function getMappers() {
  return DESCRIPTORS.map(createMapper);
}


let tmpRoot: string;
let projectDir: string;

async function fresh(projectName = "proj"): Promise<void> {
  tmpRoot = await mkdtemp(join(tmpdir(), "obagents-linker-"));
  overrideVaultRoot(tmpRoot);
  projectDir = join(tmpRoot, projectName);
  await mkdir(projectDir, { recursive: true });
}

async function readMayFail(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return "<ENOENT>";
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

describe("markers", () => {
  it("buildBlock produces start/end markers with agent name and content", () => {
    const iso = "2026-01-01T00:00:00.000Z";
    const block = buildBlock("hello", "alpha", iso);
    expect(block).toContain(buildStartMarker("alpha", iso));
    expect(block).toContain(buildEndMarker());
    expect(block).toContain("hello");
  });

  it("injectBlock replaces existing block idempotently", () => {
    const block1 = buildBlock("v1", "alpha");
    const block2 = buildBlock("v2", "alpha");
    const once = injectBlock("user rules\n", block1);
    const twice = injectBlock(once, block2);
    expect(hasBlock(twice)).toBe(true);
    expect(twice).toContain("user rules");
    expect(twice).toContain("v2");
    expect(twice).not.toContain("v1");
  });

  it("removeBlock strips the managed block and preserves user content", () => {
    const block = buildBlock("managed", "alpha");
    const content = injectBlock("user rules\n", block);
    const cleaned = removeBlock(content);
    expect(cleaned).toContain("user rules");
    expect(cleaned).not.toContain("managed");
    expect(cleaned).not.toContain("obagents:start");
  });

  it("removeBlock targets only a specific agent", () => {
    const a = buildBlock("agentA", "alpha");
    const b = buildBlock("agentB", "beta");
    const content = `${a}\n${b}`;
    const cleaned = removeBlock(content, "alpha");
    expect(cleaned).not.toContain("agentA");
    expect(cleaned).toContain("agentB");
  });
});

describe("compiler", () => {
  beforeEach(async () => {
    await fresh();
  });
  afterEach(async () => {
    overrideVaultRoot(null);
    await new Promise((r) => setTimeout(r, 20));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("compiles the triad into a single markdown string and excludes default USER.md", async () => {
    await createAgent("comp");
    const brain = await compileAgent("comp");
    expect(brain.content).toContain("## SOUL");
    expect(brain.content).toContain("## MEMORY");
    expect(brain.content).not.toContain("## USER");
    expect(brain.content).toContain("## OB Agents Runtime Protocol");
    expect(brain.needsConsolidation).toBe(false);
  });

  it("flags needsConsolidation from the structured store once the row threshold is reached", async () => {
    await createAgent("big");
    const db = openDatabase({ agentName: "big" });
    for (let i = 0; i < 20; i++) {
      addEpisode(db, { agentName: "big", source: "memory", content: `distinct memory entry ${i}` });
    }
    db.close();
    const brain = await compileAgent("big");
    expect(brain.needsConsolidation).toBe(true);
  });

  it("throws on missing agent", async () => {
    await expect(compileAgentContext("ghost")).rejects.toThrow(/does not exist/);
  });

  it("compileAgentContext matches compileAgent behavior", async () => {
    await createAgent("ctx-agent");
    const brain1 = await compileAgent("ctx-agent");
    const brain2 = await compileAgentContext("ctx-agent");
    expect(brain1).toEqual(brain2);
  });

  it("compileRosterContext compiles an adaptive mcp roster with memory instruction", async () => {
    await createAgent("r1");
    await createAgent("r2");
    const roster = await compileRosterContext(["r1", "r2"], "r1");
    expect(roster).toContain("(@r1 active)");
    expect(roster).toContain("@r1");
    expect(roster).toContain("@r2");
    expect(roster).toContain("read_state");
    expect(roster).toContain("update_state");
    expect(roster).toContain("consult_agent");
    expect(roster).not.toContain("Orchestrator");
    expect(roster).not.toContain("Linked/Created");
  });

  it("appends extraSections cleanly before the runtime protocol section", async () => {
    await createAgent("extra-agent");
    const extraSections = [
      "## Extra Rules\n\n- Rule 1\n- Rule 2",
      "## Custom Context\n\nCustom details here",
    ];
    const compiled = await compileAgentContext("extra-agent", projectDir, { extraSections });
    expect(compiled.content).toContain("## Extra Rules");
    expect(compiled.content).toContain("## Custom Context");
    const extraIndex = compiled.content.indexOf("## Extra Rules");
    const runtimeIndex = compiled.content.indexOf("## OB Agents Runtime Protocol");
    const soulIndex = compiled.content.indexOf("## SOUL");
    expect(soulIndex).toBeLessThan(extraIndex);
    expect(extraIndex).toBeLessThan(runtimeIndex);
  });
});

describe("roster memory protocol (issue 01)", () => {
  beforeEach(async () => {
    await fresh();
  });
  afterEach(async () => {
    overrideVaultRoot(null);
    await new Promise((r) => setTimeout(r, 20));
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("mcp single-agent block instructs read_state + update_state within 400 bytes", async () => {
    await createAgent("friday");
    const block = await compileRosterContext(["friday"], "friday", { mode: "mcp" });
    expect(block).toContain("read_state");
    expect(block).toContain("update_state");
    expect(block).toContain("memoryFull");
    expect(block).toContain("@friday");
    expect(block).not.toContain("consult_agent");
    expect(block).not.toContain("load_agent_context");
    expect(block).not.toContain("Orchestrator");
    expect(block).not.toContain("Linked/Created");
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(400);
  });

  it("mcp multi-agent block keeps consult guidance within 600 bytes", async () => {
    await createAgent("friday");
    await createAgent("odba");
    await createAgent("designer");
    const block = await compileRosterContext(["friday", "odba", "designer"], "friday", {
      mode: "mcp",
    });
    expect(block).toContain("read_state");
    expect(block).toContain("update_state");
    expect(block).toContain("memoryFull");
    expect(block).toContain("consult_agent");
    expect(block).toContain("load_agent_context");
    expect(block).toContain("@odba");
    expect(block).toContain("@designer");
    expect(block).not.toContain("Orchestrator");
    expect(block).not.toContain("Linked/Created");
    expect(Buffer.byteLength(block, "utf8")).toBeLessThanOrEqual(600);
  });

  it("defaults to mcp mode and accepts the legacy extra-agents array", async () => {
    await createAgent("friday");
    const implicit = await compileRosterContext(["friday"], "friday");
    const legacy = await compileRosterContext(["friday"], "friday", ["friday"]);
    for (const block of [implicit, legacy]) {
      expect(block).toContain("read_state");
      expect(block).toContain("update_state");
    }
  });

  it("passive roster omits the memory protocol (no duplication with the runtime protocol)", async () => {
    await createAgent("friday");
    await createAgent("odba");
    const single = await compileRosterContext(["friday"], "friday", { mode: "passive" });
    expect(single).not.toContain("update_state");
    expect(single).not.toContain("read_state");
    const multi = await compileRosterContext(["friday", "odba"], "friday", { mode: "passive" });
    expect(multi).not.toContain("update_state");
    expect(multi).toContain("consult_agent");
    expect(multi).toContain("load_agent_context");
  });

  it("passive target content carries RUNTIME_PROTOCOL_SECTION exactly once", async () => {
    await createAgent("golden");
    await ensureProjectMemoryExists("golden", projectDir);
    await targetAdapterEngine.applyTargets("golden", projectDir, ["generic"]);
    const raw = await readFile(join(projectDir, "AGENT.md"), "utf8");
    const inner = extractBlockContent(raw, "golden")!;
    const hits = inner.match(/## OB Agents Runtime Protocol/g) ?? [];
    expect(hits).toHaveLength(1);
    expect(inner).toContain("update_state");
  });
});

const MARKDOWN_MAPPERS: Array<{ key: string; owned: boolean; path: string }> = [
  { key: "cursor", owned: true, path: ".cursor/rules/obagents.mdc" },
  { key: "windsurf", owned: false, path: ".windsurfrules" },
  { key: "roo", owned: true, path: ".roo/rules/00-obagents.md" },
  { key: "continue", owned: true, path: ".continue/rules/00-obagents.md" },
  { key: "copilot", owned: false, path: ".github/copilot-instructions.md" },
  { key: "generic", owned: true, path: "AGENT.md" },
];

function createFakeContext(agentName: string, pDir: string, compiledContent: string): import("../../src/linker/types.js").LinkContext {
  return {
    agentName,
    projectDir: pDir,
    targets: [],
    async getRosterContent() {
      return compiledContent;
    },
    async getPassiveContent() {
      return compiledContent;
    },
    async getAgentMcpConfig() {
      return { command: "obagents", args: ["serve"] };
    }
  };
}

describe("markdown mappers (idempotency)", () => {
  beforeEach(async () => {
    await fresh();
    await createAgent("agent");
  });
  afterEach(async () => {
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  for (const { key, path } of MARKDOWN_MAPPERS) {
    it(`${key}: creates the file with a marker block on first link`, async () => {
      const adapter = getMapper(key)!;
      const context = createFakeContext("agent", projectDir, "compiled brain");
      const result = await adapter.apply(context);
      expect(result.action).toBe("created");
      const content = await readFile(join(projectDir, path), "utf8");
      expect(content).toContain("obagents:start");
      expect(content).toContain("obagents:end");
      expect(content).toContain("compiled brain");
    });

    it(`${key}: re-link replaces block idempotently without duplication`, async () => {
      const adapter = getMapper(key)!;
      let context = createFakeContext("agent", projectDir, "first version");
      await adapter.apply(context);
      context = createFakeContext("agent", projectDir, "second version");
      const result = await adapter.apply(context);
      expect(result.action).toBe("updated");
      const content = await readFile(join(projectDir, path), "utf8");
      expect(content).toContain("second version");
      expect(content).not.toContain("first version");
      const startCount = (content.match(/obagents:start/g) || []).length;
      expect(startCount).toBe(1);
    });

    it(`${key}: appends block into existing user file without destroying it`, async () => {
      const adapter = getMapper(key)!;
      const filePath = join(projectDir, path);
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, "user rules\n", "utf8");
      const context = createFakeContext("agent", projectDir, "managed");
      const result = await adapter.apply(context);
      expect(result.action).toBe("modified");
      const content = await readFile(filePath, "utf8");
      expect(content).toContain("user rules");
      expect(content).toContain("managed");
    });

    it(`${key}: clean removes the standalone owned file`, async () => {
      const adapter = getMapper(key)!;
      const context = createFakeContext("agent", projectDir, "managed");
      await adapter.apply(context);
      await adapter.remove(context, { agentName: "agent" });
      const remaining = await readMayFail(join(projectDir, path));
      expect(remaining).toBe("<ENOENT>");
    });
  }

  it("windsurf/copilot: clean preserves user content after removing block", async () => {
    const adapter = getMapper("windsurf")!;
    const path = ".windsurfrules";
    await writeFile(join(projectDir, path), "user rules\n", "utf8");
    const context = createFakeContext("agent", projectDir, "managed");
    await adapter.apply(context);
    await adapter.remove(context, { agentName: "agent" });
    const remaining = await readFile(join(projectDir, path), "utf8");
    expect(remaining).toContain("user rules");
    expect(remaining).not.toContain("managed");
  });
});

describe("claude-code mapper", () => {
  let settingsPath: string;

  beforeEach(async () => {
    await fresh("claude-proj");
    await createAgent("agent");
    const settingsDir = join(tmpRoot, "claude-settings");
    await mkdir(settingsDir, { recursive: true });
    settingsPath = join(settingsDir, "settings.json");
    const { overrideClaudeSettingsPath } = await import("../../src/utils/paths.js");
    overrideClaudeSettingsPath(settingsPath);
  });
  afterEach(async () => {
    overrideVaultRoot(null);
    const { overrideClaudeSettingsPath } = await import("../../src/utils/paths.js");
    overrideClaudeSettingsPath(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("writes CLAUDE.md with markers and registers path in settings.json", async () => {
    const adapter = getMapper("claude-code")!;
    const context = createFakeContext("agent", projectDir, "brain");
    await adapter.apply(context);
    const content = await readFile(join(projectDir, "CLAUDE.md"), "utf8");
    expect(content).toContain("obagents:start");
    expect(content).toContain("brain");
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    expect(settings.contextPaths).toContain(join(projectDir, "CLAUDE.md"));
  });

  it("clean removes the path from settings.json", async () => {
    const adapter = getMapper("claude-code")!;
    const context = createFakeContext("agent", projectDir, "brain");
    await adapter.apply(context);
    await adapter.remove(context, { agentName: "agent" });
    const settings = JSON.parse(await readFile(settingsPath, "utf8"));
    expect(settings.contextPaths).not.toContain(join(projectDir, "CLAUDE.md"));
  });
});

describe("command-code mapper", () => {
  beforeEach(async () => {
    await fresh("command-code-proj");
    await createAgent("agent");
    // The user-scope config is shared across tests in this file (one isolated
    // temp home): reset it so per-project entries from other tests don't leak.
    await rm(pathResolver.getCommandCodeMcpPath(), { force: true });
  });
  afterEach(async () => {
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("writes AGENTS.md with markers and registers the MCP server in the user-scope command-code config", async () => {
    const adapter = getMapper("command-code")!;
    const context = createFakeContext("agent", projectDir, "brain");
    const result = await adapter.apply(context);
    expect(result.action).toBe("created");
    const content = await readFile(join(projectDir, "AGENTS.md"), "utf8");
    expect(content).toContain("obagents:start");
    expect(content).toContain("obagents:end");
    expect(content).toContain("brain");

    // The MCP entry lands in the isolated virtual home, not the project.
    const mcpPath = pathResolver.getCommandCodeMcpPath();
    const mcp = JSON.parse(await readFile(mcpPath, "utf8"));
    expect(mcp.mcpServers[getProjectMcpServerName(projectDir)]).toEqual({
      transport: "stdio",
      command: "obagents",
      args: ["serve"],
    });
  });

  it("re-link is idempotent: one block and one MCP entry", async () => {
    const adapter = getMapper("command-code")!;
    let context = createFakeContext("agent", projectDir, "first version");
    await adapter.apply(context);
    context = createFakeContext("agent", projectDir, "second version");
    await adapter.apply(context);
    const content = await readFile(join(projectDir, "AGENTS.md"), "utf8");
    expect(content).toContain("second version");
    expect(content).not.toContain("first version");
    const startCount = (content.match(/obagents:start/g) || []).length;
    expect(startCount).toBe(1);
    const mcp = JSON.parse(await readFile(pathResolver.getCommandCodeMcpPath(), "utf8"));
    expect(Object.keys(mcp.mcpServers)).toHaveLength(1);
  });

  it("clean removes the agent's block and retracts the project's own MCP entry", async () => {
    const filePath = join(projectDir, "AGENTS.md");
    await writeFile(filePath, "user rules\n", "utf8");
    const adapter = getMapper("command-code")!;
    const context = createFakeContext("agent", projectDir, "managed");
    await adapter.apply(context);
    await adapter.remove(context, { agentName: "agent" });
    const remaining = await readFile(filePath, "utf8");
    expect(remaining).toContain("user rules");
    expect(remaining).not.toContain("managed");

    // Unlink retracts exactly what link wrote: the per-project entry is gone.
    const mcpPath = pathResolver.getCommandCodeMcpPath();
    const mcp = JSON.parse(await readFile(mcpPath, "utf8"));
    expect(mcp.mcpServers[getProjectMcpServerName(projectDir)]).toBeUndefined();
  });
});

describe("aider mapper", () => {
  beforeEach(async () => {
    await fresh("aider-proj");
    await createAgent("agent");
  });
  afterEach(async () => {
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("writes vault triad paths into the read: array of .aider.conf.yml", async () => {
    const adapter = getMapper("aider")!;
    const context = createFakeContext("agent", projectDir, "ignored");
    await adapter.apply(context);
    const raw = await readFile(join(projectDir, ".aider.conf.yml"), "utf8");
    expect(raw).toContain("read:");
    expect(raw).toContain("SOUL.md");
    expect(raw).toContain("MEMORY.md");
    expect(raw).toContain("USER.md");
  });

  it("idempotently re-links without duplicating read entries", async () => {
    const adapter = getMapper("aider")!;
    const context = createFakeContext("agent", projectDir, "ignored");
    await adapter.apply(context);
    await adapter.apply(context);
    const raw = await readFile(join(projectDir, ".aider.conf.yml"), "utf8");
    const soulMatches = raw.match(/SOUL\.md/g) || [];
    expect(soulMatches.length).toBe(1);
  });

  it("clean removes the agent's triad paths", async () => {
    const adapter = getMapper("aider")!;
    const context = createFakeContext("agent", projectDir, "ignored");
    await adapter.apply(context);
    await adapter.remove(context, { agentName: "agent" });
    expect(await exists(join(projectDir, ".aider.conf.yml"))).toBe(false);
  });

  it("preserves existing user read entries on clean", async () => {
    const adapter = getMapper("aider")!;
    const context = createFakeContext("agent", projectDir, "ignored");
    await writeFile(join(projectDir, ".aider.conf.yml"), "read: [OTHER.md]\n", "utf8");
    await adapter.apply(context);
    await adapter.remove(context, { agentName: "agent" });
    const raw = await readFile(join(projectDir, ".aider.conf.yml"), "utf8");
    expect(raw).toContain("OTHER.md");
  });
});

describe("passive compilation golden layout (generic target)", () => {
  let passiveTmp: string;
  let passiveProj: string;

  beforeEach(async () => {
    passiveTmp = await mkdtemp(join(tmpdir(), "obagents-passive-"));
    overrideVaultRoot(passiveTmp);
    await createAgent("golden");
    passiveProj = join(passiveTmp, "proj");
    await mkdir(passiveProj, { recursive: true });
    // The link flow bootstraps project-scoped MEMORY.md before compiling.
    await ensureProjectMemoryExists("golden", passiveProj);
  });

  afterEach(async () => {
    overrideVaultRoot(null);
    await rm(passiveTmp, { recursive: true, force: true });
  });

  it("writes the exact golden passive layout for a fresh agent", async () => {
    await targetAdapterEngine.applyTargets("golden", passiveProj, ["generic"]);

    const raw = await readFile(join(passiveProj, "AGENT.md"), "utf8");
    const lines = raw.split("\n");

    // Markers wrap the entire file: start marker first, end marker last.
    expect(lines[0]!).toMatch(
      /^<!-- obagents:start agent="golden" generated="\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
    );
    expect(raw).toMatch(/<!-- obagents:end -->\n$/);

    // Passive layout = passive roster block + compiled agent triad.
    const inner = extractBlockContent(raw, "golden")!;
    expect(inner).toContain("## OB Agents — @golden");
    expect(inner).toContain("You are **@golden**.");
    // No MCP memory protocol in passive mode: the runtime protocol below is its only copy.
    expect(inner).not.toContain("Orchestrator");
    expect(inner).not.toContain("Linked/Created");
    expect(inner).toContain("## SOUL\n\n# golden\n\n## Role\n\nA highly capable AI assistant.");
    expect(inner).toContain("## MEMORY\n\n# Working Memory");
    // A default (uncustomized) USER context is suppressed from passive output.
    expect(inner).not.toContain("## USER");
    expect(inner).toContain("## OB Agents Runtime Protocol");
  });

  it("emits a stable block for two linked agents on the same passive target", async () => {
    await createAgent("second");
    await ensureProjectMemoryExists("second", passiveProj);
    // Production link flow passes the project roster + active agent explicitly.
    await targetAdapterEngine.applyTargets("golden", passiveProj, ["generic"], {
      rosterAgents: ["golden", "second"],
      activeAgent: "golden",
    });
    await targetAdapterEngine.applyTargets("second", passiveProj, ["generic"], {
      rosterAgents: ["golden", "second"],
      activeAgent: "second",
    });

    const raw = await readFile(join(passiveProj, "AGENT.md"), "utf8");
    const goldenInner = extractBlockContent(raw, "golden")!;
    const secondInner = extractBlockContent(raw, "second")!;

    // Each block carries its own roster (agent-scoped, not shared).
    expect(goldenInner).toContain("## OB Agents — Hive (@golden active)");
    expect(secondInner).toContain("## OB Agents — Hive (@second active)");
    expect(goldenInner).toContain("@second");
    expect(secondInner).toContain("@golden");
    expect(goldenInner).not.toContain("## SOUL\n\n# second");
    expect(secondInner).not.toContain("## SOUL\n\n# golden");
  });
});

describe("registry of mappers", () => {
  it("exposes all supported targets", () => {
    const keys = getMappers().map((m) => m.key);
    for (const target of SUPPORTED_TARGETS) {
      expect(keys).toContain(target);
      expect(getMapper(target)).toBeDefined();
    }
  });

  it("returns undefined for unknown target", () => {
    expect(getMapper("nope")).toBeUndefined();
  });
});