import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  __setCodexSpawn,
  __resetCodexSpawn,
  type CodexSpawn,
} from "../../src/linker/codex-cli.js";
import {
  removeCodexRegistration,
  retireCodexBareEntry,
  isCodexAbsenceDiagnostic,
} from "../../src/linker/mappers/declarations.js";
import { logger } from "../../src/utils/logger.js";

/* Synchronous async-iterable of one chunk of stdio. */
function fakeStream(text: string | null) {
  if (text === null) return null;
  const source = [Buffer.from(text, "utf8")];
  return {
    [Symbol.asyncIterator]: () => ({
      next: async () =>
        source.length
          ? { value: source.shift() as Buffer, done: false }
          : { value: undefined, done: true },
    }),
  };
}

function spawnError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/** Fake spawner routing on the argv: record every call for assertions. */
function makeRouter(
  routes: Array<{ match: (args: string[]) => boolean; code: number | Error; stdout?: string; stderr?: string }>,
  calls: string[][],
): CodexSpawn {
  return (_cmd, args, _opts) => {
    calls.push([...args]);
    const route = routes.find((r) => r.match(args)) ?? routes[routes.length - 1]!;
    if (route.code instanceof Error) {
      return { code: Promise.reject(route.code), stdout: null, stderr: null };
    }
    return {
      code: Promise.resolve(route.code),
      stdout: fakeStream(route.stdout ?? null) as never,
      stderr: fakeStream(route.stderr ?? null) as never,
    };
  };
}

const PROJECT = "/virtual/project";

describe("codex absence detection is anchored to registry phrasing", () => {
  afterEach(() => __resetCodexSpawn());

  it.each([
    "No MCP server registered under that name",
    "No server found with that name",
    "MCP server 'obagents-abc' not found",
    "Server \"obagents\" does not exist",
    "unknown MCP server: obagents-abc",
    "No such server: obagents-abc",
  ])("treats %j as already-absent", async (getStderr) => {
    const calls: string[][] = [];
    __setCodexSpawn(
      makeRouter(
        [
          { match: (a) => a[1] === "remove", code: 1, stderr: "remove failed" },
          { match: (a) => a[1] === "get", code: 1, stderr: getStderr },
          // Scope probe: no --scope advertised keeps args plain.
          { match: () => true, code: 0, stdout: "usage: codex mcp" },
        ],
        calls,
      ),
    );
    await expect(removeCodexRegistration("obagents-abc", PROJECT)).resolves.toBeUndefined();
    expect(isCodexAbsenceDiagnostic(getStderr)).toBe(true);
  });

  it.each([
    "no response from helper",
    "socket hang up",
    "request timed out after 5000ms",
    "Service unavailable",
    "ECONNREFUSED 127.0.0.1:8080",
    "codex exited with code 1: transient internal error",
  ])("never misclassifies transient %j as already-absent", async (getStderr) => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      const calls: string[][] = [];
      __setCodexSpawn(
        makeRouter(
          [
            { match: (a) => a[1] === "remove", code: 1, stderr: "remove failed badly" },
            { match: (a) => a[1] === "get", code: 1, stderr: getStderr },
            { match: () => true, code: 0, stdout: "usage: codex mcp" },
          ],
          calls,
        ),
      );
      await expect(removeCodexRegistration("obagents-abc", PROJECT)).rejects.toThrow(
        /Codex MCP removal failed/,
      );
      expect(isCodexAbsenceDiagnostic(getStderr)).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("preserves both the remove diagnostic and the follow-up get diagnostic", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      __setCodexSpawn(
        makeRouter(
          [
            { match: (a) => a[1] === "remove", code: 1, stderr: "remove exploded marker-remove" },
            { match: (a) => a[1] === "get", code: 1, stderr: "socket hang up marker-get" },
            { match: () => true, code: 0, stdout: "usage: codex mcp" },
          ],
          [],
        ),
      );
      const err = await removeCodexRegistration("obagents-abc", PROJECT).catch((e: unknown) => e);
      expect(String((err as Error).message)).toContain("marker-remove");
      expect(String((err as Error).message)).toContain("marker-get");
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("codex missing-binary detection uses the process error code", () => {
  afterEach(() => __resetCodexSpawn());

  it("skips removal with a warning when spawn rejects with code ENOENT", async () => {
    const warningSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});
    try {
      __setCodexSpawn(() => ({
        code: Promise.reject(spawnError("ENOENT", "spawn codex ENOENT")),
        stdout: null,
        stderr: null,
      }));
      await expect(removeCodexRegistration("obagents-abc", PROJECT)).resolves.toBeUndefined();
      expect(warningSpy).toHaveBeenCalledWith(expect.stringContaining("not available"));
    } finally {
      warningSpy.mockRestore();
    }
  });

  it("does NOT treat stderr containing ENOENT for other reasons as a missing binary", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    try {
      __setCodexSpawn(
        makeRouter(
          [
            {
              match: (a) => a[1] === "remove",
              code: 1,
              stderr: "helper failed: ENOENT looking up socket marker-enoent-stderr",
            },
            { match: (a) => a[1] === "get", code: 1, stderr: "socket hang up" },
            { match: () => true, code: 0, stdout: "usage: codex mcp" },
          ],
          [],
        ),
      );
      // No silent skip: the removal failure surfaces (with both diagnostics),
      // so no orphan entry is masked as "already absent".
      await expect(removeCodexRegistration("obagents-abc", PROJECT)).rejects.toThrow(
        /marker-enoent-stderr/,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("codex bare-entry retirement is managed-only", () => {
  beforeEach(() => __resetCodexSpawn());
  afterEach(() => __resetCodexSpawn());

  const MANAGED_GET = JSON.stringify({ command: "obagents", args: ["serve", "--project", PROJECT] });
  const FOREIGN_GET = JSON.stringify({ command: "/usr/bin/my-server", args: ["--port", "8080"] });

  async function runRetire(getStdout: string | null, getCode = 0): Promise<string[][]> {
    const calls: string[][] = [];
    __setCodexSpawn(
      makeRouter(
        [
          { match: (a) => a[1] === "get", code: getCode, stdout: getStdout ?? undefined },
          { match: (a) => a[1] === "remove", code: 0 },
          { match: () => true, code: 0, stdout: "usage: codex mcp" },
        ],
        calls,
      ),
    );
    await retireCodexBareEntry(PROJECT, "obagents");
    return calls;
  }

  it("removes the bare entry when `mcp get` shows our wiring", async () => {
    const calls = await runRetire(MANAGED_GET);
    expect(calls.some((a) => a[1] === "remove" && a[2] === "obagents")).toBe(true);
  });

  it("preserves a foreign bare entry and warns instead of removing", async () => {
    const warningSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});
    try {
      const calls = await runRetire(FOREIGN_GET);
      expect(calls.some((a) => a[1] === "remove" && a[2] === "obagents")).toBe(false);
      expect(warningSpy).toHaveBeenCalledWith(expect.stringContaining("Preserving"));
    } finally {
      warningSpy.mockRestore();
    }
  });

  it("treats an already-absent bare entry as success without removing", async () => {
    const calls: string[][] = [];
    __setCodexSpawn(
      makeRouter(
        [
          { match: (a) => a[1] === "get", code: 1, stderr: "No MCP server registered under that name" },
          { match: (a) => a[1] === "remove", code: 0 },
          { match: () => true, code: 0, stdout: "usage: codex mcp" },
        ],
        calls,
      ),
    );
    await expect(retireCodexBareEntry(PROJECT, "obagents")).resolves.toBeUndefined();
    expect(calls.some((a) => a[1] === "remove" && a[2] === "obagents")).toBe(false);
  });

  it("preserves the bare entry when the probe fails transiently", async () => {
    const warningSpy = vi.spyOn(logger, "warning").mockImplementation(() => {});
    try {
      const calls: string[][] = [];
      __setCodexSpawn(
        makeRouter(
          [
            { match: (a) => a[1] === "get", code: 1, stderr: "socket hang up" },
            { match: (a) => a[1] === "remove", code: 0 },
            { match: () => true, code: 0, stdout: "usage: codex mcp" },
          ],
          calls,
        ),
      );
      await expect(retireCodexBareEntry(PROJECT, "obagents")).resolves.toBeUndefined();
      expect(calls.some((a) => a[1] === "remove" && a[2] === "obagents")).toBe(false);
      expect(warningSpy).toHaveBeenCalled();
    } finally {
      warningSpy.mockRestore();
    }
  });
});
