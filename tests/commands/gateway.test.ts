import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { useMemoryFileSystem, useNodeFileSystem, fs } from "../../src/utils/fs.js";
import { pathResolver, overrideVaultRoot } from "../../src/utils/paths.js";
import { installGateway, uninstallGateway, getGatewayStatus } from "../../src/linker/gateway.js";
import { getAgentMcpConfig } from "../../src/linker/engine.js";
import { vaultSyncEngine } from "../../src/vault/sync.js";
import { createAgent } from "../../src/vault/agent.js";
import { createProgram } from "../../src/cli.js";
import { __resetCodexSpawn } from "../../src/linker/codex-cli.js";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

const spawnMock = vi.mocked(spawn);

function spawnExited(code: number): EventEmitter {
  const child = new EventEmitter();
  // Advertise `--scope` on the probe's help read so the codex scope probe
  // reports supported and registration carries the user-scope entries these
  // tests assert (mirrors a CLI that supports --scope).
  (child as any).stdout = {
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from("--scope <scope>  the scope to register the server under\n");
    },
  };
  (child as any).stderr = null;
  queueMicrotask(() => child.emit("exit", code));
  return <EventEmitter & { stdout: unknown }>child;
}

function spawnExitedWithStdout(code: number, stdoutText: string): EventEmitter {
  const child = new EventEmitter();
  (child as any).stdout = {
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from(stdoutText);
    },
  };
  (child as any).stderr = null;
  queueMicrotask(() => child.emit("exit", code));
  return <EventEmitter & { stdout: unknown }>child;
}

describe("obagents gateway commands & global registration", () => {
  beforeEach(async () => {
      useMemoryFileSystem();
      overrideVaultRoot("/virtual/vault");
      pathResolver.setHomeDir("/virtual/home");
      spawnMock.mockReset();
      __resetCodexSpawn();
    });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    pathResolver.reset();
    vi.restoreAllMocks();
  });

  it("installGateway ensures user-level MCP entries across global-capable tools", async () => {
    spawnMock.mockImplementation(() => spawnExited(0) as any);

    const projectDir = "/virtual/project";
    const expected = getAgentMcpConfig("gateway", projectDir);
    const { installed, errors } = await installGateway({ projectDir });
    expect(errors).toHaveLength(0);
    expect(installed).toContain("cursor");
    expect(installed).toContain("copilot");
    expect(installed).toContain("claude-code");
    expect(installed).toContain("opencode");
    expect(installed).toContain("antigravity");
    expect(installed).toContain("codex");

    // Non-core/legacy global tools are no longer managed by the gateway.
    expect(installed).not.toContain("windsurf");
    expect(installed).not.toContain("roo");
    expect(installed).not.toContain("continue");

    // Each project owns its own per-project entry pinned to its directory.
    const cursorMcp = JSON.parse(await fs.readFile(pathResolver.getCursorMcpPath(), "utf8"));
    expect(cursorMcp.mcpServers[expected.name!]).toEqual({ command: "obagents", args: expected.args });
    expect(expected.args).toEqual(["serve", "--project", projectDir]);

    const claudeMcp = JSON.parse(await fs.readFile(pathResolver.getClaudeCodeMcpPath(), "utf8"));
    expect(claudeMcp.mcpServers[expected.name!]).toEqual({ command: "obagents", args: expected.args });

    // Verify Codex spawn call carries the same per-project entry.
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "add", expected.name!, "--scope", "user", "--", "obagents", ...expected.args],
      expect.anything(),
    );
  });

  it("uninstallGateway removes user-level MCP entries across global-capable tools", async () => {    // The legacy bare-entry probe (`mcp get obagents`) reports wiring we
    // wrote, so managed-only retirement removes it after the per-project
    // entry.
    spawnMock.mockImplementation(((...callArgs: unknown[]) => {
      const args = callArgs[1] as string[];
      if (args[0] === "mcp" && args[1] === "get" && args[2] === "obagents") {
        return spawnExitedWithStdout(0, JSON.stringify({ command: "obagents", args: ["serve"] })) as any;
      }
      return spawnExited(0) as any;
    }) as typeof spawn);

    const projectDir = "/virtual/project";
    const expected = getAgentMcpConfig("gateway", projectDir);
    await installGateway({ projectDir });
    const { uninstalled, errors } = await uninstallGateway({ projectDir });
    expect(errors).toHaveLength(0);
    expect(uninstalled).toContain("cursor");
    expect(uninstalled).toContain("codex");

    const cursorMcp = JSON.parse(await fs.readFile(pathResolver.getCursorMcpPath(), "utf8"));
    expect(cursorMcp.mcpServers[expected.name!]).toBeUndefined();

    // The per-project entry was removed; the legacy bare retirement runs
    // best-effort afterwards.
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "remove", expected.name!, "--scope", "user"],
      expect.anything(),
    );
    expect(spawnMock).toHaveBeenLastCalledWith(
      "codex",
      ["mcp", "remove", "obagents", "--scope", "user"],
      expect.anything(),
    );
  });

  it("getGatewayStatus lists each supported tool with registered/missing state", async () => {
    spawnMock.mockImplementation(() => spawnExited(0) as any);

    await installGateway({ projectDir: "/virtual/project" });
    const status = await getGatewayStatus("/virtual/project");

    expect(status).toHaveLength(8);
    const cursorStatus = status.find((s) => s.key === "cursor");
    expect(cursorStatus?.status).toBe("registered");
    expect(cursorStatus?.global).toBe(true);

    const commandCodeStatus = status.find((s) => s.key === "command-code");
    expect(commandCodeStatus).toBeDefined();
    expect(commandCodeStatus?.global).toBe(true);

    // Non-core/legacy tools (e.g. kilo) do NOT appear in the core gateway status list.
    expect(status.find((s) => s.key === "kilo")).toBeUndefined();
  });

  it("linkAgent writes the per-project MCP entry for global tools and removes it on unlink", async () => {
    spawnMock.mockImplementation(() => spawnExited(0) as any);
    await createAgent("dev");

    const projectDir = "/virtual/project";
    const expected = getAgentMcpConfig("dev", projectDir);
    await vaultSyncEngine.linkAgent("dev", {
      targets: ["cursor", "generic"],
      projectDir,
    });

    // Global tool (cursor) wrote this project's entry to the home dir.
    const cursorMcp = JSON.parse(await fs.readFile(pathResolver.getCursorMcpPath(), "utf8"));
    expect(cursorMcp.mcpServers[expected.name!]).toBeDefined();

    // Project-scoped core target (generic) wrote to project dir (AGENT.md)
    const agentMd = await fs.readFile(`${projectDir}/AGENT.md`, "utf8");
    expect(agentMd).toContain("obagents:start");

    // Unlinking dev removes the generic AGENT.md (last agent) and retracts
    // the project's own cursor MCP entry.
    await vaultSyncEngine.unlinkAgent("dev", {
      targets: ["cursor", "generic"],
      projectDir,
    });

    const cursorMcpAfter = JSON.parse(await fs.readFile(pathResolver.getCursorMcpPath(), "utf8"));
    expect(cursorMcpAfter.mcpServers[expected.name!]).toBeUndefined();

    await expect(fs.readFile(`${projectDir}/AGENT.md`, "utf8")).rejects.toThrow();
  });

  it("linking multiple agents to a project produces at most one obagents file per tool", async () => {
    spawnMock.mockImplementation(() => spawnExited(0) as any);
    await createAgent("agent1");
    await createAgent("agent2");

    const projectDir = "/virtual/project";
    await vaultSyncEngine.linkAgent("agent1", { targets: ["generic"], projectDir });
    await vaultSyncEngine.linkAgent("agent2", { targets: ["generic"], projectDir });

    // Both agents share the generic adapter's single AGENT.md roster.
    const md = await fs.readFile(`${projectDir}/AGENT.md`, "utf8");
    expect(md).toContain("@agent1");
    expect(md).toContain("@agent2");

    // Unlink agent1 -> agent2 still linked to generic -> AGENT.md roster remains
    await vaultSyncEngine.unlinkAgent("agent1", { targets: ["generic"], projectDir });
    const mdMid = await fs.readFile(`${projectDir}/AGENT.md`, "utf8");
    expect(mdMid).toContain("@agent2");
    expect(mdMid).not.toContain("@agent1");

    // Unlink agent2 -> no linked agents left -> AGENT.md is removed
    await vaultSyncEngine.unlinkAgent("agent2", { targets: ["generic"], projectDir });
    await expect(fs.readFile(`${projectDir}/AGENT.md`, "utf8")).rejects.toThrow();
  });

  it("CLI obagents gateway subcommands execute cleanly", async () => {
    spawnMock.mockImplementation(() => spawnExited(0) as any);
    const program = createProgram();

    await program.parseAsync(["node", "obagents", "gateway", "install"]);
    await program.parseAsync(["node", "obagents", "gateway", "status"]);
    await program.parseAsync(["node", "obagents", "gateway", "uninstall"]);

    const expected = getAgentMcpConfig("gateway", process.cwd());
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "add", expected.name!, "--scope", "user", "--", expect.any(String), ...expected.args],
      expect.anything(),
    );
  });

  it("installGateway --dry-run mutates zero files and spawns zero processes", async () => {
    spawnMock.mockImplementation(() => spawnExited(0) as any);

    const projectDir = "/virtual/project";
    const globalPaths = [
      pathResolver.getCursorMcpPath(),
      pathResolver.getClaudeCodeMcpPath(),
      pathResolver.getCopilotMcpPath(),
      pathResolver.getOpenCodeMcpPath(),
      pathResolver.getAntigravityMcpPath(),
      pathResolver.getCommandCodeMcpPath(),
      pathResolver.getContinueMcpPath(),
    ];
    for (const p of globalPaths) {
      await fs.mkdir(p.slice(0, p.lastIndexOf("/")), { recursive: true });
      await fs.writeFile(p, `{"sentinel":"${p}"}\n`, "utf8");
    }
    const before = new Map<string, string>();
    for (const p of globalPaths) before.set(p, await fs.readFile(p, "utf8"));

    const { installed, errors } = await installGateway({ projectDir, dryRun: true });

    expect(errors).toHaveLength(0);
    // Intent is still reported (what WOULD be registered), including codex.
    expect(installed).toContain("codex");
    expect(installed).toContain("cursor");
    // The Hard Dry-Run Guarantee: no external command, no file mutation.
    expect(spawnMock).not.toHaveBeenCalled();
    for (const [p, bytes] of before) {
      expect(await fs.readFile(p, "utf8")).toBe(bytes);
    }
  });

  it("uninstallGateway --dry-run mutates zero files and spawns zero processes", async () => {
    spawnMock.mockImplementation(() => spawnExited(0) as any);

    const projectDir = "/virtual/project";
    const expected = getAgentMcpConfig("gateway", projectDir);
    await installGateway({ projectDir });
    expect(
      JSON.parse(await fs.readFile(pathResolver.getCursorMcpPath(), "utf8")).mcpServers[expected.name!],
    ).toBeDefined();

    const globalPaths = [
      pathResolver.getCursorMcpPath(),
      pathResolver.getClaudeCodeMcpPath(),
      pathResolver.getCopilotMcpPath(),
      pathResolver.getOpenCodeMcpPath(),
      pathResolver.getAntigravityMcpPath(),
      pathResolver.getCommandCodeMcpPath(),
      pathResolver.getContinueMcpPath(),
    ];
    const before = new Map<string, string>();
    for (const p of globalPaths) {
      if (fs.existsSync(p)) before.set(p, await fs.readFile(p, "utf8"));
    }

    spawnMock.mockClear();
    const { uninstalled, errors } = await uninstallGateway({ projectDir, dryRun: true });

    expect(errors).toHaveLength(0);
    expect(uninstalled).toContain("codex");
    expect(uninstalled).toContain("cursor");
    expect(spawnMock).not.toHaveBeenCalled();
    // The per-project entry survives the dry run byte-identically.
    for (const [p, bytes] of before) {
      expect(await fs.readFile(p, "utf8")).toBe(bytes);
    }
    expect(
      JSON.parse(await fs.readFile(pathResolver.getCursorMcpPath(), "utf8")).mcpServers[expected.name!],
    ).toBeDefined();
  });

  it("gateway install preserves a foreign bare Codex entry while retiring a managed one", async () => {
    const projectDir = "/virtual/project";
    const routeForeign = ((...callArgs: unknown[]) => {
      const args = callArgs[1] as string[];
      if (args[0] === "mcp" && args[1] === "get" && args[2] === "obagents") {
        return spawnExitedWithStdout(
          0,
          JSON.stringify({ command: "/usr/bin/my-server", args: ["--port", "8080"] }),
        ) as any;
      }
      return spawnExited(0) as any;
    }) as typeof spawn;

    spawnMock.mockImplementation(routeForeign);
    const { installed, errors } = await installGateway({ projectDir });
    expect(errors).toHaveLength(0);
    expect(installed).toContain("codex");
    // The foreign bare entry survived: probed, never removed.
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "get", "obagents", "--scope", "user"],
      expect.anything(),
    );
    expect(
      spawnMock.mock.calls.some((c) => (c[1] as string[])[1] === "remove" && (c[1] as string[])[2] === "obagents"),
    ).toBe(false);
  });

  it("gateway uninstall preserves a foreign bare Codex entry", async () => {
    const projectDir = "/virtual/project";
    spawnMock.mockImplementation(((...callArgs: unknown[]) => {
      const args = callArgs[1] as string[];
      if (args[0] === "mcp" && args[1] === "get" && args[2] === "obagents") {
        return spawnExitedWithStdout(
          0,
          JSON.stringify({ command: "/usr/bin/my-server", args: ["--port", "8080"] }),
        ) as any;
      }
      return spawnExited(0) as any;
    }) as typeof spawn);

    const { uninstalled, errors } = await uninstallGateway({ projectDir });
    expect(errors).toHaveLength(0);
    expect(uninstalled).toContain("codex");
    // The per-project entry was removed; the foreign bare entry survived.
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "get", "obagents", "--scope", "user"],
      expect.anything(),
    );
    expect(
      spawnMock.mock.calls.some((c) => (c[1] as string[])[1] === "remove" && (c[1] as string[])[2] === "obagents"),
    ).toBe(false);
  });
});
