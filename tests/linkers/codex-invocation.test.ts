import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createMapper } from "../../src/linker/mappers/base.js";
import { DESCRIPTORS } from "../../src/linker/mappers/declarations.js";
import { resolveBinaryCommand } from "../../src/linker/mcp.js";
import { getProjectMcpServerName } from "../../src/linker/mcp-naming.js";
import { useMemoryFileSystem, useNodeFileSystem } from "../../src/utils/fs.js";
import { logger } from "../../src/utils/logger.js";
import type { LinkContext } from "../../src/linker/types.js";
import { __resetCodexSpawn } from "../../src/linker/codex-cli.js";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(),
}));

const spawnMock = vi.mocked(spawn);

const codexMapper = createMapper(DESCRIPTORS.find((d) => d.key === "codex")!);

const PROJECT = "/virtual/project with spaces & shell$(metas)";

function createFakeContext(agentName: string, projectDir: string): LinkContext {
  return {
    agentName,
    projectDir,
    targets: ["codex"],
    async getRosterContent() {
      return "roster";
    },
    async getPassiveContent() {
      return "passive";
    },
    async getAgentMcpConfig() {
      return { command: "obagents", args: ["serve", agentName] };
    },
  };
}

function spawnExited(code: number): EventEmitter {
  const child = new EventEmitter();
  // Advertise `--scope` so the codex scope probe detects support and the
  // registration call carries the user-scope args this suite asserts.
  (child as any).stdout = {
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from("--scope <scope>  the scope to register the server under\n");
    },
  };
  (child as any).stderr = null;
  queueMicrotask(() => child.emit("exit", code));
  return <EventEmitter & { stderr: unknown }>child;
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
  return <EventEmitter & { stderr: unknown }>child;
}

function spawnExitedWithStderr(code: number, stderrText: string): EventEmitter {
  const child = new EventEmitter();
  (child as any).stdout = null;
  (child as any).stderr = {
    [Symbol.asyncIterator]: async function* () {
      yield Buffer.from(stderrText);
    },
  };
  queueMicrotask(() => child.emit("exit", code));
  return <EventEmitter & { stderr: unknown }>child;
}

describe("codex mapper external invocation", () => {
  beforeEach(() => {
    useMemoryFileSystem();
    spawnMock.mockReset();
    __resetCodexSpawn();
  });

  afterEach(() => {
    useNodeFileSystem();
    vi.restoreAllMocks();
  });

  it("spawns codex mcp add with the per-project user-scope registration", async () => {
    const agentName = "dev-agent";
    const context = createFakeContext(agentName, PROJECT);
    spawnMock.mockImplementation(() => spawnExited(0) as any);

    await codexMapper.apply(context);

    const serverName = getProjectMcpServerName(PROJECT);
    // The scope-probe (`codex mcp add --help`) spawns first; the registration
    // spawn follows. Only the second call carries the user-scope registration.
    expect(spawnMock).toHaveBeenCalledTimes(2);
    expect(spawnMock.mock.calls[0]).toEqual(
      expect.arrayContaining(["codex", ["mcp", "add", "--help"]]),
    );
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      [
        "mcp",
        "add",
        serverName,
        "--scope",
        "user",
        "--",
        resolveBinaryCommand(),
        "serve",
        "--project",
        PROJECT,
      ],
      expect.objectContaining({ cwd: PROJECT }),
    );
  });

  it("spawns codex mcp remove with the per-project server when unlinking the last agent", async () => {
    const agentName = "dev-agent";
    const context = createFakeContext(agentName, PROJECT);
    // The legacy bare-entry probe (`mcp get obagents`) reports wiring we
    // wrote, so managed-only retirement removes it after the per-project
    // entry.
    spawnMock.mockImplementation(((...callArgs: unknown[]) => {
      const args = callArgs[1] as string[];
      if (args[0] === "mcp" && args[1] === "get" && args[2] === "obagents") {
        return spawnExitedWithStdout(0, JSON.stringify({ command: "obagents", args: ["serve"] })) as any;
      }
      return spawnExited(0) as any;
    }) as typeof spawn);

    await codexMapper.apply(context);
    spawnMock.mockClear();
    await codexMapper.remove(context, { agentName });

    const serverName = getProjectMcpServerName(PROJECT);
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "remove", serverName, "--scope", "user"],
      expect.objectContaining({ cwd: PROJECT }),
    );
    // Best-effort retirement of the pre-per-project bare entry runs too.
    expect(spawnMock).toHaveBeenCalledWith(
      "codex",
      ["mcp", "remove", "obagents", "--scope", "user"],
      expect.objectContaining({ cwd: PROJECT }),
    );
  });

  it("keeps the shared per-project codex entry while another agent still uses the target", async () => {
    const context = createFakeContext("dev-agent", PROJECT);
    spawnMock.mockImplementation(() => spawnExited(0) as any);

    await codexMapper.remove(context, { agentName: "dev-agent", otherAgentHasTarget: true });

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("treats an already-absent codex entry as a successful unlink", async () => {
    const context = createFakeContext("dev-agent", PROJECT);
    // remove fails; the follow-up `mcp get` reports the entry as not
    // registered, so unlink resolves without throwing.
    spawnMock.mockImplementation(((...callArgs: unknown[]) => {
      const args = callArgs[1] as string[];
      if (args[0] === "mcp" && args[1] === "get") {
        return spawnExitedWithStderr(1, "No MCP server registered under that name") as any;
      }
      return spawnExited(1) as any;
    }) as typeof spawn);

    await expect(
      codexMapper.remove(context, { agentName: "dev-agent" }),
    ).resolves.toEqual({ cleaned: expect.any(Boolean) });
  });

  it("surfaces the removal failure when the probe cannot confirm absence", async () => {
    const context = createFakeContext("dev-agent", PROJECT);
    // remove fails and the follow-up `mcp get` fails for infrastructure
    // reasons (not a missing binary, not a not-found entry): the outcome is
    // unknown, so unlink rejects instead of reporting a success it cannot
    // prove.
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter();
      setImmediate(() => child.emit("error", new Error("socket hang up")));
      return child as any;
    });

    await expect(
      codexMapper.remove(context, { agentName: "dev-agent" }),
    ).rejects.toThrow(/Codex MCP removal failed/);
  });

  it("skips codex removal with a warning when the CLI is not installed", async () => {
    const warningSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});
    const context = createFakeContext("dev-agent", PROJECT);
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter();
      // A real missing binary surfaces as a spawn error carrying the process
      // error code (never a bare message substring).
      const err = Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });
      setImmediate(() => child.emit("error", err));
      return child as any;
    });

    await expect(
      codexMapper.remove(context, { agentName: "dev-agent" }),
    ).resolves.toEqual({ cleaned: expect.any(Boolean) });
    expect(warningSpy).toHaveBeenCalledWith(expect.stringContaining("not available"));
  });

  it("executes no external command under dry-run", async () => {
    const context = createFakeContext("dev-agent", PROJECT);

    await codexMapper.apply(context, { dryRun: true });
    await codexMapper.remove(context, { agentName: "dev-agent", dryRun: true });

    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails loudly when the codex MCP registration command fails", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const warningSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});
    const context = createFakeContext("dev-agent", PROJECT);
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter();
      setImmediate(() => child.emit("error", new Error("codex not found")));
      return child as any;
    });

    await expect(codexMapper.apply(context)).rejects.toThrow(
      /Codex MCP registration failed/,
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("Codex MCP registration failed"),
    );
    expect(warningSpy).not.toHaveBeenCalled();
  });

  it("treats a failing codex command as a fatal link error", async () => {
    const context = createFakeContext("dev-agent", PROJECT);
    spawnMock.mockImplementation(() => {
      const child = new EventEmitter();
      setImmediate(() => child.emit("exit", 1));
      return child as any;
    });

    await expect(codexMapper.apply(context)).rejects.toThrow(
      /Codex MCP registration failed/,
    );
  });
});
