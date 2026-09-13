import { describe, it, expect } from "vitest";
import { commandcodeAdapter } from "../../src/linker/adapters/mcp.js";

describe("commandcodeAdapter", () => {
  it("injects a stdio transport entry under mcpServers", () => {
    const config: Record<string, unknown> = { unrelated: "keep" };
    commandcodeAdapter.inject(config, "obagents", "obagents-bin", ["serve"]);
    expect(config.unrelated).toBe("keep");
    expect(config.mcpServers).toEqual({
      obagents: { transport: "stdio", command: "obagents-bin", args: ["serve"] },
    });
  });

  it("replaces a stale per-agent entry with the gateway key", () => {
    const config: Record<string, unknown> = {
      mcpServers: {
        "obagents-old-1": { transport: "stdio", command: "x", args: [] },
      },
    };
    commandcodeAdapter.inject(config, "obagents", "obagents-bin", ["serve"]);
    expect(Object.keys(config.mcpServers as object)).toEqual(["obagents"]);
  });

  it("retracts only the named server", () => {
    const config: Record<string, unknown> = {
      mcpServers: {
        obagents: { transport: "stdio", command: "obagents-bin", args: ["serve"] },
        other: { transport: "http", url: "https://example.com" },
      },
    };
    commandcodeAdapter.retract(config, "obagents", "test");
    expect(config.mcpServers).toEqual({
      other: { transport: "http", url: "https://example.com" },
    });
  });

  it("checkRegistration reports in-sync, drifted, and missing", () => {
    const good = {
      mcpServers: {
        obagents: { transport: "stdio", command: "obagents-bin", args: ["serve"] },
      },
    };
    expect(
      commandcodeAdapter.checkRegistration(good, "obagents", "obagents-bin", ["serve"]).status,
    ).toBe("in-sync");

    const wrongShape = {
      mcpServers: { obagents: { command: "obagents-bin", args: ["serve"] } },
    };
    expect(
      commandcodeAdapter.checkRegistration(wrongShape, "obagents", "obagents-bin", ["serve"]).status,
    ).toBe("drifted");

    expect(
      commandcodeAdapter.checkRegistration({}, "obagents", "obagents-bin", ["serve"]).status,
    ).toBe("missing");
  });

  it("flags stale per-agent entries as drifted", () => {
    const config = {
      mcpServers: {
        obagents: { transport: "stdio", command: "obagents-bin", args: ["serve"] },
        "obagents-old-2": { transport: "stdio", command: "x", args: [] },
      },
    };
    const res = commandcodeAdapter.checkRegistration(config, "obagents", "obagents-bin", ["serve"]);
    expect(res.status).toBe("drifted");
    expect(res.diff).toContain("obagents-old-2");
  });
});
