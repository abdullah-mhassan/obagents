import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { useMemoryFileSystem, useNodeFileSystem, fs } from "../../src/utils/fs.js";
import { overrideVaultRoot, pathResolver } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { vaultSyncEngine } from "../../src/vault/sync.js";
import { vaultGraph } from "../../src/vault/link-graph.js";
import { targetAdapterEngine, getAgentMcpConfig, getProjectMcpServerName } from "../../src/linker/engine.js";
import { isProjectMcpKey, isStaleObagentsKey } from "../../src/linker/adapters/mcp.js";
import { parseJsonc } from "../../src/linker/mcp.js";
import { diffProject } from "../../src/linker/diff.js";
import { getGatewayStatus } from "../../src/linker/gateway.js";
import { __resetCodexSpawn } from "../../src/linker/codex-cli.js";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

const spawnMock = vi.mocked(spawn);

function spawnExited(code: number): EventEmitter {
  const child = new EventEmitter();
  (child as any).stdout = null;
  (child as any).stderr = null;
  queueMicrotask(() => child.emit("exit", code));
  return child;
}

const PROJECT_A = "/virtual/proj-a";
const PROJECT_B = "/virtual/proj-b";

async function readCursorMcp(): Promise<any> {
  return parseJsonc(await fs.readFile(pathResolver.getCursorMcpPath(), "utf8")) as any;
}

describe("multi-project MCP routing", () => {
  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    pathResolver.setHomeDir("/virtual/home");
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => spawnExited(0) as any);
    __resetCodexSpawn();
    await createAgent("dev");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    pathResolver.reset();
    vi.restoreAllMocks();
  });

  it("names the per-project server obagents-<projectHash> and pins serve --project", () => {
    const a1 = getAgentMcpConfig("dev", PROJECT_A);
    const a2 = getAgentMcpConfig("dev", PROJECT_A);
    expect(a1.name).toBe(a2.name);
    expect(a1.name).toMatch(/^obagents-[0-9a-f]{12}$/);
    expect(a1.name).toBe(getProjectMcpServerName(PROJECT_A));
    expect(a1.args).toEqual(["serve", "--project", PROJECT_A]);

    const b = getAgentMcpConfig("dev", PROJECT_B);
    expect(b.name).not.toBe(a1.name);
    expect(b.args).toEqual(["serve", "--project", PROJECT_B]);
  });

  it("classifies per-project keys as current and per-agent keys as stale", () => {
    expect(isProjectMcpKey("obagents-0123456789ab")).toBe(true);
    expect(isProjectMcpKey("obagents")).toBe(false);
    expect(isProjectMcpKey("obagents-swe-123456")).toBe(false);
    expect(isStaleObagentsKey("obagents-swe-123456")).toBe(true);
    expect(isStaleObagentsKey("obagents-0123456789ab")).toBe(false);
    expect(isStaleObagentsKey("obagents")).toBe(false);
  });

  it("two projects coexist on the same global target without clobbering", async () => {
    await vaultSyncEngine.linkAgent("dev", { targets: ["cursor"], projectDir: PROJECT_A });
    await vaultSyncEngine.linkAgent("dev", { targets: ["cursor"], projectDir: PROJECT_B });

    const mcp = await readCursorMcp();
    const expectedA = getAgentMcpConfig("dev", PROJECT_A);
    const expectedB = getAgentMcpConfig("dev", PROJECT_B);
    expect(mcp.mcpServers[expectedA.name!]).toBeDefined();
    expect(mcp.mcpServers[expectedB.name!]).toBeDefined();
    expect(mcp.mcpServers[expectedA.name!].args).toEqual(["serve", "--project", PROJECT_A]);
    expect(mcp.mcpServers[expectedB.name!].args).toEqual(["serve", "--project", PROJECT_B]);

    // Both projects report in-sync, and gateway status agrees with diff.
    for (const projectDir of [PROJECT_A, PROJECT_B]) {
      const diff = await diffProject(projectDir);
      expect(diff.targets.find((t) => t.key === "cursor")?.status).toBe("in-sync");
      const status = await getGatewayStatus(projectDir);
      expect(status.find((s) => s.key === "cursor")?.status).toBe("registered");
    }
  });

  it("unlink retracts exactly its own project entry and preserves the sibling", async () => {
    await vaultSyncEngine.linkAgent("dev", { targets: ["cursor"], projectDir: PROJECT_A });
    await vaultSyncEngine.linkAgent("dev", { targets: ["cursor"], projectDir: PROJECT_B });

    await vaultSyncEngine.unlinkAgent("dev", { targets: ["cursor"], projectDir: PROJECT_A });

    const mcp = await readCursorMcp();
    const expectedA = getAgentMcpConfig("dev", PROJECT_A);
    const expectedB = getAgentMcpConfig("dev", PROJECT_B);
    expect(mcp.mcpServers[expectedA.name!]).toBeUndefined();
    expect(mcp.mcpServers[expectedB.name!]).toBeDefined();
  });

  it("link→unlink removes the MCP key for every file-based MCP target", async () => {
    const targets = ["cursor", "copilot", "claude-code", "opencode", "antigravity", "command-code"] as const;
    const configPaths: Record<string, () => string> = {
      cursor: () => pathResolver.getCursorMcpPath(),
      copilot: () => pathResolver.getCopilotMcpPath(),
      "claude-code": () => pathResolver.getClaudeCodeMcpPath(),
      opencode: () => pathResolver.getOpenCodeMcpPath(),
      antigravity: () => pathResolver.getAntigravityMcpPath(),
      "command-code": () => pathResolver.getCommandCodeMcpPath(),
    };
    const expectedName = getAgentMcpConfig("dev", PROJECT_A).name!;

    for (const target of targets) {
      await vaultSyncEngine.linkAgent("dev", { targets: [target], projectDir: PROJECT_A });
      const raw = await fs.readFile(configPaths[target]!(), "utf8");
      expect(raw).toContain(expectedName);

      await vaultSyncEngine.unlinkAgent("dev", { targets: [target], projectDir: PROJECT_A });
      const after = parseJsonc(await fs.readFile(configPaths[target]!(), "utf8")) as any;
      const haystack = JSON.stringify(after);
      expect(haystack).not.toContain(expectedName);
    }
  });

  it("unlink cleans legacy windsurf/roo/continue MCP entries", async () => {
    const legacy = ["windsurf", "roo", "continue"] as const;
    const expectedName = getAgentMcpConfig("dev", PROJECT_A).name!;
    for (const target of legacy) {
      await targetAdapterEngine.applyTarget("dev", PROJECT_A, target, { dryRun: false });
      await vaultGraph.link("dev", [target], PROJECT_A);
    }

    for (const target of legacy) {
      await vaultSyncEngine.unlinkAgent("dev", { targets: [target], projectDir: PROJECT_A });
    }

    const windsurf = parseJsonc(await fs.readFile(pathResolver.getWindsurfMcpPath(), "utf8")) as any;
    expect(JSON.stringify(windsurf)).not.toContain(expectedName);
    const roo = parseJsonc(await fs.readFile(pathResolver.getRooMcpPath(), "utf8")) as any;
    expect(JSON.stringify(roo)).not.toContain(expectedName);
    const cont = parseJsonc(await fs.readFile(pathResolver.getContinueMcpPath(), "utf8")) as any;
    expect(JSON.stringify(cont)).not.toContain(expectedName);
  });

  it("codex link registers the per-project server and unlink removes it", async () => {
    const expected = getAgentMcpConfig("dev", PROJECT_A);
    await vaultSyncEngine.linkAgent("dev", { targets: ["codex"], projectDir: PROJECT_A });

    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "add", expected.name!, "--", expect.any(String), "serve", "--project", PROJECT_A],
      expect.objectContaining({ cwd: PROJECT_A }),
    );

    spawnMock.mockClear();
    await vaultSyncEngine.unlinkAgent("dev", { targets: ["codex"], projectDir: PROJECT_A });
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "remove", expected.name!],
      expect.objectContaining({ cwd: PROJECT_A }),
    );
  });

  it("link migrates a managed legacy bare obagents entry instead of leaving a second route", async () => {
    const mcpPath = pathResolver.getCursorMcpPath();
    await fs.mkdir("/virtual/home/.cursor", { recursive: true });
    await fs.writeFile(
      mcpPath,
      JSON.stringify({ mcpServers: { obagents: { command: "obagents", args: ["serve", "--project", "/elsewhere"] } } }),
      "utf8",
    );

    await vaultSyncEngine.linkAgent("dev", { targets: ["cursor"], projectDir: PROJECT_A });

    const mcp = await readCursorMcp();
    const expected = getAgentMcpConfig("dev", PROJECT_A);
    expect(mcp.mcpServers[expected.name!]).toBeDefined();
    // The legacy bare entry pointed at another project with our own binary:
    // leaving it would keep a live misroute, so link retires it.
    expect(mcp.mcpServers["obagents"]).toBeUndefined();
  });
});
