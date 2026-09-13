import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { adapters } from "../../src/linker/adapters/mcp.js";
import { parseJsonc, manageMcpConfig, type McpFormat } from "../../src/linker/mcp.js";
import { useMemoryFileSystem, useNodeFileSystem, fs } from "../../src/utils/fs.js";
import { overrideVaultRoot, pathResolver } from "../../src/utils/paths.js";
import { getProjectMcpServerName } from "../../src/linker/mcp-naming.js";

describe("MCP Format Adapters", () => {
  const serverName = "obagents-test-1234567890ab";
  const command = "obagents";
  const args = ["serve", "test", "--project", "/app"];

  describe("mcpServers format (Cursor, Windsurf, Roo)", () => {
    const adapter = adapters.mcpServers!;
    it("injects configuration", () => {
      const result = adapter.inject({}, serverName, command, args);
      expect(result.mcpServers[serverName]).toEqual({ command, args });
    });
    it("retracts configuration", () => {
      const config = { mcpServers: { [serverName]: { command, args } } };
      const result = adapter.retract(config, serverName, "test");
      expect(result.mcpServers[serverName]).toBeUndefined();
    });
    it("strips stale obagents-* entries and preserves legacy myagent-* and custom entries", () => {
      const config = {
        mcpServers: {
          "obagents-swe-123456": { command: "obagents", args: ["serve"] },
          "myagent-legacy": { command: "myagent", args: [] },
          "custom-tool": { command: "custom-tool", args: [] },
        },
      };
      const result = adapter.inject(config, "obagents", command, args);
      expect(result.mcpServers["obagents-swe-123456"]).toBeUndefined();
      expect(result.mcpServers["myagent-legacy"]).toEqual({ command: "myagent", args: [] });
      expect(result.mcpServers["custom-tool"]).toEqual({ command: "custom-tool", args: [] });
      expect(result.mcpServers["obagents"]).toEqual({ command, args });
    });
    it("reports drifted in checkRegistration when stale obagents-* entry is present", () => {
      const config = {
        mcpServers: {
          obagents: { command, args },
          "obagents-swe-123456": { command, args },
        },
      };
      const res = adapter.checkRegistration(config, "obagents", command, args);
      expect(res.status).toBe("drifted");
      expect(res.diff).toContain("obagents-swe-123456");
    });
    it("preserves a sibling project's per-project entry on inject and in checkRegistration", () => {
      const sibling = "obagents-0123456789ab";
      const config = {
        mcpServers: {
          [sibling]: { command: "obagents", args: ["serve", "--project", "/sibling"] },
        },
      };
      const result = adapter.inject(config, "obagents-abcdef012345", command, args);
      expect(result.mcpServers[sibling]).toBeDefined();
      expect(result.mcpServers["obagents-abcdef012345"]).toBeDefined();
      const res = adapter.checkRegistration(
        result,
        "obagents-abcdef012345",
        command,
        args,
      );
      expect(res.status).toBe("in-sync");
    });
  });

  describe("servers format (GitHub Copilot)", () => {
    const adapter = adapters.servers!;
    it("injects configuration", () => {
      const result = adapter.inject({}, serverName, command, args);
      expect(result.servers[serverName]).toEqual({ type: "stdio", command, args });
    });
    it("retracts configuration", () => {
      const config = { servers: { [serverName]: { type: "stdio", command, args } } };
      const result = adapter.retract(config, serverName, "test");
      expect(result.servers[serverName]).toBeUndefined();
    });
    it("strips stale obagents-* entries and preserves legacy myagent-* and custom entries", () => {
      const config = {
        servers: {
          "obagents-swe-123456": { type: "stdio", command: "obagents", args: ["serve"] },
          "myagent-legacy": { type: "stdio", command: "myagent", args: [] },
          "custom-tool": { type: "stdio", command: "custom-tool", args: [] },
        },
      };
      const result = adapter.inject(config, "obagents", command, args);
      expect(result.servers["obagents-swe-123456"]).toBeUndefined();
      expect(result.servers["myagent-legacy"]).toEqual({ type: "stdio", command: "myagent", args: [] });
      expect(result.servers["custom-tool"]).toEqual({ type: "stdio", command: "custom-tool", args: [] });
      expect(result.servers["obagents"]).toEqual({ type: "stdio", command, args });
    });
    it("reports drifted in checkRegistration when stale obagents-* entry is present", () => {
      const config = {
        servers: {
          obagents: { type: "stdio", command, args },
          "obagents-swe-123456": { type: "stdio", command, args },
        },
      };
      const res = adapter.checkRegistration(config, "obagents", command, args);
      expect(res.status).toBe("drifted");
      expect(res.diff).toContain("obagents-swe-123456");
    });
  });

  describe("opencode format", () => {
    const adapter = adapters.opencode!;
    it("injects configuration into named server map", () => {
      const result = adapter.inject({}, serverName, command, args);
      expect(result.mcp[serverName]).toEqual({
        type: "local",
        command: [command, ...args],
        cwd: ".",
      });
    });
    it("retracts configuration by server key", () => {
      const config = {
        mcp: {
          [serverName]: {
            type: "local",
            command: [command, ...args],
            cwd: ".",
          },
        },
      };
      const result = adapter.retract(config, serverName, "test");
      expect(result.mcp[serverName]).toBeUndefined();
    });
    it("strips stale obagents-* entries and preserves legacy myagent-* and custom entries", () => {
      const config = {
        mcp: {
          "obagents-swe-123456": { type: "local", command: ["obagents", "serve"], cwd: "." },
          "myagent-legacy": { type: "local", command: ["myagent"], cwd: "." },
          "custom-tool": { type: "local", command: ["custom-tool"], cwd: "." },
        },
      };
      const result = adapter.inject(config, "obagents", command, args);
      expect(result.mcp["obagents-swe-123456"]).toBeUndefined();
      expect(result.mcp["myagent-legacy"]).toEqual({ type: "local", command: ["myagent"], cwd: "." });
      expect(result.mcp["custom-tool"]).toEqual({ type: "local", command: ["custom-tool"], cwd: "." });
      expect(result.mcp["obagents"]).toEqual({ type: "local", command: [command, ...args], cwd: "." });
    });
    it("reports drifted in checkRegistration when stale obagents-* entry is present", () => {
      const config = {
        mcp: {
          obagents: { type: "local", command: [command, ...args], cwd: "." },
          "obagents-swe-123456": { type: "local", command: [command, ...args], cwd: "." },
        },
      };
      const res = adapter.checkRegistration(config, "obagents", command, args);
      expect(res.status).toBe("drifted");
      expect(res.diff).toContain("obagents-swe-123456");
    });
  });

  describe("array format (Continue)", () => {
    const adapter = adapters.array!;
    it("injects configuration into empty or non-array config", () => {
      const result = adapter.inject({}, serverName, command, args);
      expect(result.mcpServers).toHaveLength(1);
      expect(result.mcpServers[0]).toEqual({ name: serverName, type: "stdio", command, args });
    });
    it("retracts configuration", () => {
      const config = {
        mcpServers: [{ name: serverName, type: "stdio", command, args }],
      };
      const result = adapter.retract(config, serverName, "test");
      expect(result.mcpServers).toHaveLength(0);
    });
    it("strips stale obagents-* entries and preserves legacy myagent-* and custom entries", () => {
      const config = {
        mcpServers: [
          { name: "obagents-swe-123456", type: "stdio", command: "obagents", args: ["serve"] },
          { name: "myagent-legacy", type: "stdio", command: "myagent", args: [] },
          { name: "custom-tool", type: "stdio", command: "custom-tool", args: [] },
        ],
      };
      const result = adapter.inject(config, "obagents", command, args);
      expect(result.mcpServers.find((s: any) => s.name === "obagents-swe-123456")).toBeUndefined();
      expect(result.mcpServers.find((s: any) => s.name === "myagent-legacy")).toEqual({
        name: "myagent-legacy",
        type: "stdio",
        command: "myagent",
        args: [],
      });
      expect(result.mcpServers.find((s: any) => s.name === "custom-tool")).toEqual({
        name: "custom-tool",
        type: "stdio",
        command: "custom-tool",
        args: [],
      });
      expect(result.mcpServers.find((s: any) => s.name === "obagents")).toEqual({
        name: "obagents",
        type: "stdio",
        command,
        args,
      });
    });
    it("reports drifted in checkRegistration when stale obagents-* entry is present", () => {
      const config = {
        mcpServers: [
          { name: "obagents", type: "stdio", command, args },
          { name: "obagents-swe-123456", type: "stdio", command, args },
        ],
      };
      const res = adapter.checkRegistration(config, "obagents", command, args);
      expect(res.status).toBe("drifted");
      expect(res.diff).toContain("obagents-swe-123456");
    });
  });

  describe("JSONC parser & error handling", () => {
    it("parses single-line and multi-line comments and trailing commas", () => {
      const jsonc = `{
        // single line comment
        "name": "test", /* block comment */
        "items": [
          "a",
          "b",
        ],
      }`;
      const parsed = parseJsonc(jsonc);
      expect(parsed).toEqual({ name: "test", items: ["a", "b"] });
    });

    it("throws actionable Error on malformed JSONC in manageMcpConfig", async () => {
      useMemoryFileSystem();
      try {
        const configPath = "/test/mcp.json";
        await fs.writeFile(configPath, "{ malformed json: true, }", "utf8");
        await expect(
          manageMcpConfig({
            agentName: "test",
            projectDir: "/test",
            configPath,
            format: "mcpServers",
            action: "link",
          }),
        ).rejects.toThrow("Failed to parse MCP configuration file at /test/mcp.json");
      } finally {
        useNodeFileSystem();
      }
    });
  });
});

describe("manageMcpConfig dry-run (Hard Dry-Run Guarantee)", () => {
  const PROJECT = "/virtual/project";

  // Every global-config writer the gateway and link paths reach, keyed by
  // the home-resolved path each format owns.
  function globalCases(): Array<{ format: McpFormat; configPath: () => string }> {
    return [
      { format: "mcpServers", configPath: () => pathResolver.getCursorMcpPath() },
      { format: "mcpServers", configPath: () => pathResolver.getClaudeCodeMcpPath() },
      { format: "servers", configPath: () => pathResolver.getCopilotMcpPath() },
      { format: "opencode", configPath: () => pathResolver.getOpenCodeMcpPath() },
      { format: "array", configPath: () => pathResolver.getContinueMcpPath() },
      { format: "commandcode", configPath: () => pathResolver.getCommandCodeMcpPath() },
    ];
  }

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

  it("link dryRun leaves every existing global config byte-identical", async () => {
    const before = new Map<string, string>();
    for (const { configPath } of globalCases()) {
      const p = configPath();
      await fs.mkdir(p.slice(0, p.lastIndexOf("/")), { recursive: true });
      await fs.writeFile(p, `{"sentinel":"${p}"}\n`, "utf8");
      before.set(p, await fs.readFile(p, "utf8"));
    }

    for (const { format, configPath } of globalCases()) {
      await manageMcpConfig({
        agentName: "dry",
        projectDir: PROJECT,
        configPath: configPath(),
        format,
        action: "link",
        dryRun: true,
      });
    }

    for (const [p, bytes] of before) {
      expect(await fs.readFile(p, "utf8")).toBe(bytes);
    }
  });

  it("link dryRun creates no file when the global config is absent", async () => {
    for (const { format, configPath } of globalCases()) {
      const p = configPath();
      expect(fs.existsSync(p)).toBe(false);
      await manageMcpConfig({
        agentName: "dry",
        projectDir: PROJECT,
        configPath: p,
        format,
        action: "link",
        dryRun: true,
      });
      expect(fs.existsSync(p)).toBe(false);
    }
  });

  it("unlink dryRun leaves an existing per-project entry byte-identical", async () => {
    const before = new Map<string, string>();
    for (const { format, configPath } of globalCases()) {
      const p = configPath();
      await manageMcpConfig({
        agentName: "dry",
        projectDir: PROJECT,
        configPath: p,
        format,
        action: "link",
      });
      before.set(p, await fs.readFile(p, "utf8"));
      expect(before.get(p)).toContain(getProjectMcpServerName(PROJECT));
    }

    for (const { format, configPath } of globalCases()) {
      await manageMcpConfig({
        agentName: "dry",
        projectDir: PROJECT,
        configPath: configPath(),
        format,
        action: "unlink",
        dryRun: true,
      });
    }

    for (const [p, bytes] of before) {
      expect(await fs.readFile(p, "utf8")).toBe(bytes);
    }
  });
});
