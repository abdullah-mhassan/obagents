import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { manageMcpConfig, parseJsonc } from "../../src/linker/mcp.js";
import { diffProject, fixDrift } from "../../src/linker/diff.js";
import { useMemoryFileSystem, useNodeFileSystem, fs } from "../../src/utils/fs.js";
import { createAgent } from "../../src/vault/agent.js";
import { overrideVaultRoot, pathResolver } from "../../src/utils/paths.js";
import { vaultSyncEngine } from "../../src/vault/sync.js";
import { installGateway } from "../../src/linker/gateway.js";
import { __resetCodexSpawn, runCodexCapture } from "../../src/linker/codex-cli.js";
import { getProjectMcpServerName } from "../../src/linker/mcp-naming.js";
import { logger } from "../../src/utils/logger.js";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

const spawnMock = vi.mocked(spawn);

function spawnExited(code: number): EventEmitter {
  const child = new EventEmitter();
  // Advertise `--scope` so the codex scope probe reports supported.
  (child as any).stdout = {
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from("--scope <scope>  the scope to register the server under\n");
    },
  };
  (child as any).stderr = null;
  queueMicrotask(() => child.emit("exit", code));
  return child;
}

describe("MCP Auto-Migration of Stale Per-Agent Entries", () => {
  const PROJECT = "/virtual/project";

  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    pathResolver.setHomeDir("/virtual/home");
    // Never reach the real `codex` binary: installGateway exercises the
    // codex branch, which must stay a mocked spawn (V9).
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => spawnExited(0) as any);
    __resetCodexSpawn();
    await createAgent("swe");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    pathResolver.reset();
    vi.restoreAllMocks();
  });

  it("migrates mcpServers format (Cursor/Windsurf/Roo): strips obagents-*, preserves myagent-* & custom, preserves comments, logs warning", async () => {
    const configPath = "/virtual/project/.cursor/mcp.json";
    const initialContent = `{
  // Main Cursor MCP config
  "mcpServers": {
    "obagents-swe-123456": {
      "command": "obagents",
      "args": ["serve"]
    },
    // Legacy myagent entry
    "myagent-legacy": {
      "command": "myagent",
      "args": []
    },
    "custom-tool": {
      "command": "custom-mcp"
    }
  }
}`;
    await fs.mkdir("/virtual/project/.cursor", { recursive: true });
    await fs.writeFile(configPath, initialContent, "utf8");

    const warningSpy = vi.spyOn(logger, "warning");

    await manageMcpConfig({
      agentName: "swe",
      projectDir: PROJECT,
      configPath,
      format: "mcpServers",
      action: "link",
    });

    const updatedRaw = await fs.readFile(configPath, "utf8");
    expect(updatedRaw).toContain("// Main Cursor MCP config");
    expect(updatedRaw).toContain('"myagent-legacy"');
    expect(updatedRaw).toContain('"custom-tool"');
    expect(updatedRaw).toContain(`"${getProjectMcpServerName(PROJECT)}"`);
    expect(updatedRaw).not.toContain('"obagents-swe-123456"');

    expect(warningSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Legacy MCP entry "myagent-legacy" detected/),
    );

    // Test idempotence
    const firstRunContent = updatedRaw;
    await manageMcpConfig({
      agentName: "swe",
      projectDir: PROJECT,
      configPath,
      format: "mcpServers",
      action: "link",
    });
    const secondRunContent = await fs.readFile(configPath, "utf8");
    expect(secondRunContent).toBe(firstRunContent);
  });

  it("migrates servers format (Copilot): strips obagents-*, preserves myagent-* & custom", async () => {
    const configPath = "/virtual/project/.vscode/mcp.json";
    const initialContent = `{
  "servers": {
    "obagents-swe-123456": { "type": "stdio", "command": "obagents", "args": ["serve"] },
    "myagent-legacy": { "type": "stdio", "command": "myagent", "args": [] },
    "custom-mcp": { "type": "stdio", "command": "custom", "args": [] }
  }
}`;
    await fs.mkdir("/virtual/project/.vscode", { recursive: true });
    await fs.writeFile(configPath, initialContent, "utf8");

    const warningSpy = vi.spyOn(logger, "warning");

    await manageMcpConfig({
      agentName: "swe",
      projectDir: PROJECT,
      configPath,
      format: "servers",
      action: "link",
    });

    const parsed = parseJsonc(await fs.readFile(configPath, "utf8")) as any;
    expect(parsed.servers["obagents-swe-123456"]).toBeUndefined();
    expect(parsed.servers["myagent-legacy"]).toEqual({ type: "stdio", command: "myagent", args: [] });
    expect(parsed.servers["custom-mcp"]).toEqual({ type: "stdio", command: "custom", args: [] });
    expect(parsed.servers[getProjectMcpServerName(PROJECT)]).toBeDefined();

    expect(warningSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Legacy MCP entry "myagent-legacy" detected/),
    );
  });

  it("migrates opencode format (OpenCode CLI): strips obagents-*, preserves myagent-* & custom", async () => {
    const configPath = "/virtual/project/opencode.json";
    const initialContent = `{
  "mcp": {
    "obagents-swe-123456": { "type": "local", "command": ["obagents", "serve"], "cwd": "." },
    "myagent-legacy": { "type": "local", "command": ["myagent"], "cwd": "." },
    "custom-mcp": { "type": "local", "command": ["custom"], "cwd": "." }
  }
}`;
    await fs.writeFile(configPath, initialContent, "utf8");

    const warningSpy = vi.spyOn(logger, "warning");

    await manageMcpConfig({
      agentName: "swe",
      projectDir: PROJECT,
      configPath,
      format: "opencode",
      action: "link",
    });

    const parsed = parseJsonc(await fs.readFile(configPath, "utf8")) as any;
    expect(parsed.mcp["obagents-swe-123456"]).toBeUndefined();
    expect(parsed.mcp["myagent-legacy"]).toEqual({ type: "local", command: ["myagent"], cwd: "." });
    expect(parsed.mcp["custom-mcp"]).toEqual({ type: "local", command: ["custom"], cwd: "." });
    expect(parsed.mcp[getProjectMcpServerName(PROJECT)]).toBeDefined();

    expect(warningSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Legacy MCP entry "myagent-legacy" detected/),
    );
  });

  it("migrates array format (Continue): strips obagents-*, preserves myagent-* & custom", async () => {
    const configPath = "/virtual/project/.continue/config.json";
    const initialContent = `{
  "mcpServers": [
    { "name": "obagents-swe-123456", "type": "stdio", "command": "obagents", "args": ["serve"] },
    { "name": "myagent-legacy", "type": "stdio", "command": "myagent", "args": [] },
    { "name": "custom-mcp", "type": "stdio", "command": "custom", "args": [] }
  ]
}`;
    await fs.mkdir("/virtual/project/.continue", { recursive: true });
    await fs.writeFile(configPath, initialContent, "utf8");

    const warningSpy = vi.spyOn(logger, "warning");

    await manageMcpConfig({
      agentName: "swe",
      projectDir: PROJECT,
      configPath,
      format: "array",
      action: "link",
    });

    const parsed = parseJsonc(await fs.readFile(configPath, "utf8")) as any;
    expect(parsed.mcpServers.find((s: any) => s.name === "obagents-swe-123456")).toBeUndefined();
    expect(parsed.mcpServers.find((s: any) => s.name === "myagent-legacy")).toEqual({
      name: "myagent-legacy",
      type: "stdio",
      command: "myagent",
      args: [],
    });
    expect(parsed.mcpServers.find((s: any) => s.name === "custom-mcp")).toEqual({
      name: "custom-mcp",
      type: "stdio",
      command: "custom",
      args: [],
    });
    expect(parsed.mcpServers.find((s: any) => s.name === getProjectMcpServerName(PROJECT))).toBeDefined();

    expect(warningSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Legacy MCP entry "myagent-legacy" detected/),
    );
  });

  it("integration: link, sync, gateway install, and diff work seamlessly with auto-migration", async () => {
    const mcpPath = pathResolver.getCursorMcpPath();
    await fs.mkdir("/virtual/home/.cursor", { recursive: true });
    await fs.writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          "obagents-swe-stale": { command: "obagents", args: ["serve"] },
          "myagent-old": { command: "myagent", args: [] },
        },
      }),
      "utf8",
    );

    // 1. Link agent
    await vaultSyncEngine.linkAgent("swe", { targets: ["cursor"], projectDir: PROJECT });

    // Verify stale entry removed, per-project gateway entry added, myagent-old preserved
    let raw = await fs.readFile(mcpPath, "utf8");
    let parsed = parseJsonc(raw) as any;
    expect(parsed.mcpServers["obagents-swe-stale"]).toBeUndefined();
    expect(parsed.mcpServers["myagent-old"]).toBeDefined();
    expect(parsed.mcpServers[getProjectMcpServerName(PROJECT)]).toBeDefined();

    // 2. diff reports in-sync
    const diffRes = await diffProject(PROJECT);
    const cursorDiff = diffRes.targets.find((t) => t.key === "cursor");
    expect(cursorDiff?.status).toBe("in-sync");

    // 3. Re-inject stale entry to simulate pre-migrated state
    parsed.mcpServers["obagents-swe-stale2"] = { command: "obagents", args: ["serve"] };
    await fs.writeFile(mcpPath, JSON.stringify(parsed), "utf8");

    // diff reports drifted
    const driftedDiff = await diffProject(PROJECT);
    expect(driftedDiff.targets.find((t) => t.key === "cursor")?.status).toBe("drifted");

    // fixDrift auto-migrates and fixes drift
    const fixRes = await fixDrift(PROJECT);
    expect(fixRes.fixed).toContain("cursor");

    const afterFixDiff = await diffProject(PROJECT);
    expect(afterFixDiff.targets.find((t) => t.key === "cursor")?.status).toBe("in-sync");

    // 4. installGateway also auto-migrates stale entries
    parsed.mcpServers["obagents-stale-gw"] = { command: "obagents", args: ["serve"] };
    await fs.writeFile(mcpPath, JSON.stringify(parsed), "utf8");

    await installGateway({ projectDir: PROJECT });
    raw = await fs.readFile(mcpPath, "utf8");
    parsed = parseJsonc(raw) as any;
    expect(parsed.mcpServers["obagents-stale-gw"]).toBeUndefined();
    expect(parsed.mcpServers[getProjectMcpServerName(PROJECT)]).toBeDefined();
  });

  it("preserves a foreign bare obagents entry with a warning instead of retiring it", async () => {
    const configPath = "/virtual/project/.cursor/mcp.json";
    await fs.mkdir("/virtual/project/.cursor", { recursive: true });
    await fs.writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          obagents: { command: "user-custom-wrapper", args: ["start"] },
        },
      }),
      "utf8",
    );

    const warningSpy = vi.spyOn(logger, "warning");

    await manageMcpConfig({
      agentName: "swe",
      projectDir: PROJECT,
      configPath,
      format: "mcpServers",
      action: "link",
    });

    const parsed = parseJsonc(await fs.readFile(configPath, "utf8")) as any;
    // Foreign entry preserved; our per-project entry added alongside.
    expect(parsed.mcpServers["obagents"]).toEqual({ command: "user-custom-wrapper", args: ["start"] });
    expect(parsed.mcpServers[getProjectMcpServerName(PROJECT)]).toBeDefined();
    expect(warningSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Legacy MCP entry "obagents" detected/),
    );
  });
});

describe("codex spawn hermeticity (canary-HOME)", () => {
  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    pathResolver.setHomeDir("/virtual/home");
    spawnMock.mockReset();
    spawnMock.mockImplementation(() => spawnExited(0) as any);
    __resetCodexSpawn();
    await createAgent("swe");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    pathResolver.reset();
    vi.restoreAllMocks();
  });

  it("never hands the child the real HOME: HOME/CODEX_HOME track the resolved home", async () => {
    const realHome = homedir();
    const isolated = pathResolver.getHomeDir();
    // The suite runs under an isolated home, never the operator's own.
    expect(isolated).not.toBe(realHome);

    await runCodexCapture(["mcp", "get", "obagents-canary"], "/virtual/project");

    expect(spawnMock).toHaveBeenCalled();
    for (const call of spawnMock.mock.calls) {
      const opts = call[2] as { env?: Record<string, string | undefined> };
      // A regression to inherited process.env fails here: the child would
      // resolve ~/.codex under the real home and write a live registration.
      expect(opts.env?.HOME).toBe(isolated);
      expect(opts.env?.HOME).not.toBe(realHome);
      expect(opts.env?.CODEX_HOME).toBe(join(isolated, ".codex"));
    }
  });
});
