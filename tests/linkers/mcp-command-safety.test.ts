import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { useMemoryFileSystem, useNodeFileSystem, fs } from "../../src/utils/fs.js";
import { overrideVaultRoot, pathResolver } from "../../src/utils/paths.js";
import {
  manageMcpConfig,
  resolveBinaryCommand,
  assertSafeMcpCommand,
} from "../../src/linker/mcp.js";
import { adapters } from "../../src/linker/adapters/mcp.js";

describe("one path-aware MCP server command predicate", () => {
  const oldEnv = process.env.OBAGENTS_BIN;
  const oldArgv1 = process.argv[1];

  afterEach(() => {
    if (oldEnv === undefined) delete process.env.OBAGENTS_BIN;
    else process.env.OBAGENTS_BIN = oldEnv;
    process.argv[1] = oldArgv1 as string;
  });

  it("accepts legitimate install paths", () => {
    expect(() => assertSafeMcpCommand("obagents", "test")).not.toThrow();
    expect(() => assertSafeMcpCommand("/usr/local/bin/obagents", "test")).not.toThrow();
    expect(() => assertSafeMcpCommand("/custom/bin/obagents", "test")).not.toThrow();
    expect(() => assertSafeMcpCommand("/my dir/ob agents", "test")).not.toThrow();
    // Windows separators, drive letters, and parenthesized roots are platform
    // path characters, not shell invocations on their own.
    expect(() => assertSafeMcpCommand("C:\\tools\\ob.exe", "test")).not.toThrow();
    expect(() => assertSafeMcpCommand("C:\\Program Files (x86)\\ob\\ob.exe", "test")).not.toThrow();
  });

  it("refuses shell metacharacters from any source", () => {
    for (const evil of [
      "obagents; rm -rf ~",
      "obagents && evil",
      "obagents | evil",
      "obagents `evil`",
      "$(evil)",
      "obagents $HOME/x",
      "evil > /tmp/pwned",
      "evil < /etc/passwd",
      "obagents\nevil",
      "",
      "   ",
    ]) {
      expect(() => assertSafeMcpCommand(evil, "test-source"), `accepted ${JSON.stringify(evil)}`).toThrow(
        /test-source/,
      );
    }
  });

  it("validates the environment override", () => {
    process.env.OBAGENTS_BIN = "/custom/bin/obagents";
    expect(resolveBinaryCommand()).toBe("/custom/bin/obagents");
    process.env.OBAGENTS_BIN = "obagents; rm -rf ~";
    expect(() => resolveBinaryCommand()).toThrow(/OBAGENTS_BIN/);
  });

  it("validates the process-path fallback", () => {
    delete process.env.OBAGENTS_BIN;
    process.argv[1] = "/opt/ob/bin/obagents";
    expect(resolveBinaryCommand()).toBe("/opt/ob/bin/obagents");
    process.argv[1] = "/tmp/evil; rm -rf ~";
    expect(() => resolveBinaryCommand()).toThrow(/shell metacharacters/);
  });

  it("validates an explicit caller-supplied override before persistence", async () => {
    useMemoryFileSystem();
    try {
      overrideVaultRoot("/virtual/vault");
      pathResolver.setHomeDir("/virtual/home");
      const configPath = pathResolver.getCursorMcpPath();
      await expect(
        manageMcpConfig({
          agentName: "test",
          projectDir: "/virtual/project",
          configPath,
          format: "mcpServers",
          action: "link",
          command: "obagents; rm -rf ~",
        }),
      ).rejects.toThrow(/shell metacharacters/);
      expect(fs.existsSync(configPath)).toBe(false);
    } finally {
      useNodeFileSystem();
      overrideVaultRoot(null);
      pathResolver.reset();
    }
  });
});

describe("unexpected MCP server container shapes fail loudly with preservation", () => {
  beforeEach(() => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    pathResolver.setHomeDir("/virtual/home");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
    pathResolver.reset();
  });

  it("object adapters refuse a defined-but-unexpected container instead of coercing", () => {
    for (const [format, key] of [["mcpServers", "mcpServers"], ["servers", "servers"], ["opencode", "mcp"]] as const) {
      const adapter = adapters[format]!;
      for (const bad of ["oops", 42, [{ name: "x" }]]) {
        expect(
          () => adapter.inject({ [key]: bad }, "obagents-test", "obagents", ["serve"]),
          `${format} accepted ${JSON.stringify(bad)}`,
        ).toThrow(/preserv/);
      }
    }
  });

  it("array adapter refuses a defined-but-non-array container instead of dropping it", () => {
    const adapter = adapters.array!;
    expect(() => adapter.inject({ mcpServers: { a: 1 } }, "obagents-test", "obagents", ["serve"])).toThrow(
      /preserv/,
    );
    expect(() => adapter.inject({ mcpServers: "oops" }, "obagents-test", "obagents", ["serve"])).toThrow(
      /preserv/,
    );
    // An absent container still starts empty (fresh-file path).
    const fresh = adapter.inject({}, "obagents-test", "obagents", ["serve"]);
    expect(fresh.mcpServers).toHaveLength(1);
  });

  it("link into a config with a non-object server container fails loudly and preserves bytes", async () => {
    const configPath = "/virtual/mcp.json";
    const before = `{\n  // user settings\n  "mcpServers": "user-string",\n  "other": 1\n}\n`;
    await fs.mkdir("/virtual", { recursive: true });
    await fs.writeFile(configPath, before, "utf8");
    await expect(
      manageMcpConfig({
        agentName: "test",
        projectDir: "/virtual/project",
        configPath,
        format: "mcpServers",
        action: "link",
      }),
    ).rejects.toThrow(/preserv/);
    expect(await fs.readFile(configPath, "utf8")).toBe(before);
  });

  it("link into a config with a non-array server container for array format fails loudly and preserves bytes", async () => {
    const configPath = "/virtual/continue.json";
    const before = `{\n  "mcpServers": {"stolen": true}\n}\n`;
    await fs.mkdir("/virtual", { recursive: true });
    await fs.writeFile(configPath, before, "utf8");
    await expect(
      manageMcpConfig({
        agentName: "test",
        projectDir: "/virtual/project",
        configPath,
        format: "array",
        action: "link",
      }),
    ).rejects.toThrow(/preserv/);
    expect(await fs.readFile(configPath, "utf8")).toBe(before);
  });
});
