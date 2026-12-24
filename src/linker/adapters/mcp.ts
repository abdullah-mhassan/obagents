import { logger } from "../../utils/logger.js";
import { isProjectMcpKey } from "../mcp-naming.js";

export { isProjectMcpKey };

export function isStaleObagentsKey(key: string): boolean {
  // Per-agent entries from earlier versions (`obagents-<agent>-<hash>`) are
  // migration residue. Valid per-project entries (`obagents-<hash>`) belong
  // to a linked project — possibly a *different* project sharing this global
  // config — and must never be swept.
  return key.startsWith("obagents-") && !isProjectMcpKey(key);
}

export function isLegacyMyagentKey(key: string): boolean {
  return key.startsWith("myagent-");
}

export function cleanObjectStaleAndLegacyKeys(container: Record<string, any>): void {
  for (const key of Object.keys(container)) {
    if (isStaleObagentsKey(key)) {
      delete container[key];
    } else if (isLegacyMyagentKey(key)) {
      logger.warning(`Legacy MCP entry "${key}" detected in configuration. Preserving entry.`);
    }
  }
}

export function filterArrayStaleAndLegacyItems(list: any[]): any[] {
  const remaining: any[] = [];
  for (const item of list) {
    const name = item?.name;
    if (typeof name === "string") {
      if (isStaleObagentsKey(name)) {
        continue;
      }
      if (isLegacyMyagentKey(name)) {
        logger.warning(`Legacy MCP entry "${name}" detected in configuration. Preserving entry.`);
      }
    }
    remaining.push(item);
  }
  return remaining;
}

export function findStaleKey(keys: Iterable<string>): string | undefined {
  for (const key of keys) {
    if (isStaleObagentsKey(key)) {
      return key;
    }
  }
  return undefined;
}

export interface McpConfigAdapter {
  inject(config: any, serverName: string, command: string, args: string[]): any;
  retract(config: any, serverName: string, agentName: string): any;
  checkRegistration(
    config: unknown,
    serverName: string,
    expectedCommand: string,
    expectedArgs: string[],
  ): { status: "in-sync" | "drifted" | "missing"; diff?: string };
}

/**
 * Guard the object-container inject seam: a defined-but-unexpected server
 * container (array, string, number where `<name> -> entry` was expected)
 * fails loudly instead of being coerced into an unrecognized numeric-key
 * shape that would bypass the preservation guard. Absent containers still
 * start empty (the fresh-file path).
 */
function ensureObjectContainer(config: Record<string, any>, key: string): Record<string, any> {
  const container = config[key];
  if (container === undefined) {
    config[key] = {};
    return config[key];
  }
  if (container === null || typeof container !== "object" || Array.isArray(container)) {
    throw new Error(
      `Refusing to inject MCP server into "${key}": unexpected container shape; preserving user content.`,
    );
  }
  return container;
}

/**
 * Retract-side symmetry with `ensureObjectContainer`: absent (`undefined`)
 * is a clean no-op, but an explicit `null` or otherwise malformed container
 * fails loudly instead of reporting success without touching the file.
 */
function getObjectContainerForRetract(config: Record<string, any>, key: string): Record<string, any> | undefined {
  const container = config[key];
  if (container === undefined) return undefined;
  if (container === null || typeof container !== "object" || Array.isArray(container)) {
    throw new Error(
      `Refusing to retract MCP server from "${key}": unexpected container shape; preserving user content.`,
    );
  }
  return container;
}

/**
 * Guard the array-container inject seam: a defined-but-non-array server
 * container fails loudly instead of being silently dropped and replaced.
 */
function ensureArrayContainer(config: Record<string, any>): any[] {
  const container = config.mcpServers;
  if (container === undefined || container === null) {
    config.mcpServers = [];
    return config.mcpServers;
  }
  if (!Array.isArray(container)) {
    throw new Error(
      `Refusing to inject MCP server into "mcpServers": expected an array; preserving user content.`,
    );
  }
  return container;
}

export const mcpServersAdapter: McpConfigAdapter = {
  inject(config, serverName, command, args) {
    const container = ensureObjectContainer(config, "mcpServers");
    cleanObjectStaleAndLegacyKeys(container);
    container[serverName] = { command, args };
    return config;
  },
  retract(config, serverName) {
    const container = getObjectContainerForRetract(config, "mcpServers");
    if (container && container[serverName]) {
      delete container[serverName];
    }
    return config;
  },
  checkRegistration(config: unknown, serverName: string, expectedCommand: string, expectedArgs: string[]) {
    const c = (config && typeof config === "object" ? config : {}) as Record<string, any>;
    const container = c.mcpServers;
    // Keep in sync with ensureObjectContainer: malformed shapes must report
    // drifted, not missing, so diff and link agree instead of fix-looping.
    if (container !== undefined && (container === null || typeof container !== "object" || Array.isArray(container))) {
      return { status: "drifted", diff: `MCP container "mcpServers" has an unexpected shape; repair file manually` };
    }
    const entry = (container as Record<string, any> | undefined)?.[serverName];
    if (!entry) return { status: "missing" };
    if (!(entry.command === expectedCommand && JSON.stringify(entry.args) === JSON.stringify(expectedArgs))) {
      return { status: "drifted", diff: `MCP server "${serverName}" configuration mismatch` };
    }
    if (c.mcpServers && typeof c.mcpServers === "object") {
      const staleKey = findStaleKey(Object.keys(c.mcpServers));
      if (staleKey) {
        return { status: "drifted", diff: `Stale per-agent MCP entry "${staleKey}" present` };
      }
    }
    return { status: "in-sync" };
  },
};

export const serversAdapter: McpConfigAdapter = {
  inject(config, serverName, command, args) {
    const container = ensureObjectContainer(config, "servers");
    cleanObjectStaleAndLegacyKeys(container);
    container[serverName] = {
      type: "stdio",
      command,
      args,
    };
    return config;
  },
  retract(config, serverName) {
    const container = getObjectContainerForRetract(config, "servers");
    if (container && container[serverName]) {
      delete container[serverName];
    }
    return config;
  },
  checkRegistration(config: unknown, serverName: string, expectedCommand: string, expectedArgs: string[]) {
    const c = (config && typeof config === "object" ? config : {}) as Record<string, any>;
    const container = c.servers;
    // Keep in sync with ensureObjectContainer: malformed shapes must report
    // drifted, not missing, so diff and link agree instead of fix-looping.
    if (container !== undefined && (container === null || typeof container !== "object" || Array.isArray(container))) {
      return { status: "drifted", diff: `MCP container "servers" has an unexpected shape; repair file manually` };
    }
    const entry = (container as Record<string, any> | undefined)?.[serverName];
    if (!entry) return { status: "missing" };
    if (
      !(
        entry.type === "stdio" &&
        entry.command === expectedCommand &&
        JSON.stringify(entry.args) === JSON.stringify(expectedArgs)
      )
    ) {
      return { status: "drifted", diff: `MCP server "${serverName}" configuration mismatch` };
    }
    if (c.servers && typeof c.servers === "object") {
      const staleKey = findStaleKey(Object.keys(c.servers));
      if (staleKey) {
        return { status: "drifted", diff: `Stale per-agent MCP entry "${staleKey}" present` };
      }
    }
    return { status: "in-sync" };
  },
};

export const opencodeAdapter: McpConfigAdapter = {
  inject(config, serverName, command, args) {
    const container = ensureObjectContainer(config, "mcp");
    cleanObjectStaleAndLegacyKeys(container);
    container[serverName] = {
      type: "local",
      command: [command, ...args],
      cwd: ".",
    };
    return config;
  },
  retract(config, serverName, _agentName) {
    const container = getObjectContainerForRetract(config, "mcp");
    if (container && container[serverName]) {
      delete container[serverName];
    }
    return config;
  },
  checkRegistration(config: unknown, serverName: string, expectedCommand: string, expectedArgs: string[]) {
    const c = (config && typeof config === "object" ? config : {}) as Record<string, any>;
    const container = c.mcp;
    // Keep in sync with ensureObjectContainer: malformed shapes must report
    // drifted, not missing, so diff and link agree instead of fix-looping.
    if (container !== undefined && (container === null || typeof container !== "object" || Array.isArray(container))) {
      return { status: "drifted", diff: `MCP container "mcp" has an unexpected shape; repair file manually` };
    }
    const entry = (container as Record<string, any> | undefined)?.[serverName];
    if (!entry) return { status: "missing" };
    if (
      !(
        entry.type === "local" &&
        entry.cwd === "." &&
        JSON.stringify(entry.command) === JSON.stringify([expectedCommand, ...expectedArgs])
      )
    ) {
      return { status: "drifted", diff: `MCP server "${serverName}" configuration mismatch` };
    }
    if (c.mcp && typeof c.mcp === "object") {
      const staleKey = findStaleKey(Object.keys(c.mcp));
      if (staleKey) {
        return { status: "drifted", diff: `Stale per-agent MCP entry "${staleKey}" present` };
      }
    }
    return { status: "in-sync" };
  },
};

/**
 * Command Code MCP shape: `~/.commandcode/mcp.json` stores servers under
 * `mcpServers.<name>` with `{ transport: "stdio", command, args }`. The
 * transport key is REQUIRED by Command Code; the generic mcpServers adapter's
 * `{command, args}` shape would be ignored.
 */
export const commandcodeAdapter: McpConfigAdapter = {
  inject(config, serverName, command, args) {
    const container = ensureObjectContainer(config, "mcpServers");
    cleanObjectStaleAndLegacyKeys(container);
    container[serverName] = {
      transport: "stdio",
      command,
      args,
    };
    return config;
  },
  retract(config, serverName) {
    const container = getObjectContainerForRetract(config, "mcpServers");
    if (container && container[serverName]) {
      delete container[serverName];
    }
    return config;
  },
  checkRegistration(config: unknown, serverName: string, expectedCommand: string, expectedArgs: string[]) {
    const c = (config && typeof config === "object" ? config : {}) as Record<string, any>;
    const container = c.mcpServers;
    // Keep in sync with ensureObjectContainer: malformed shapes must report
    // drifted, not missing, so diff and link agree instead of fix-looping.
    if (container !== undefined && (container === null || typeof container !== "object" || Array.isArray(container))) {
      return { status: "drifted", diff: `MCP container "mcpServers" has an unexpected shape; repair file manually` };
    }
    const entry = (container as Record<string, any> | undefined)?.[serverName];
    if (!entry) return { status: "missing" };
    if (
      !(
        entry.transport === "stdio" &&
        entry.command === expectedCommand &&
        JSON.stringify(entry.args) === JSON.stringify(expectedArgs)
      )
    ) {
      return { status: "drifted", diff: `MCP server "${serverName}" configuration mismatch` };
    }
    if (c.mcpServers && typeof c.mcpServers === "object") {
      const staleKey = findStaleKey(Object.keys(c.mcpServers));
      if (staleKey) {
        return { status: "drifted", diff: `Stale per-agent MCP entry "${staleKey}" present` };
      }
    }
    return { status: "in-sync" };
  },
};

export const arrayAdapter: McpConfigAdapter = {
  inject(config, serverName, command, args) {
    const list = ensureArrayContainer(config);
    config.mcpServers = filterArrayStaleAndLegacyItems(list);
    const existingIndex = config.mcpServers.findIndex((s: any) => s?.name === serverName);
    const newServer = {
      name: serverName,
      type: "stdio",
      command,
      args,
    };
    if (existingIndex >= 0) {
      config.mcpServers[existingIndex] = newServer;
    } else {
      config.mcpServers.push(newServer);
    }
    return config;
  },
  retract(config, serverName) {
    const container = config.mcpServers;
    if (container === undefined || container === null) return config;
    if (!Array.isArray(container)) {
      throw new Error(
        `Refusing to retract MCP server from "mcpServers": unexpected container shape; preserving user content.`,
      );
    }
    const index = container.findIndex((s: any) => s?.name === serverName);
    if (index >= 0) {
      container.splice(index, 1);
    }
    return config;
  },
  checkRegistration(config: unknown, serverName: string, expectedCommand: string, expectedArgs: string[]) {
    const c = (config && typeof config === "object" ? config : {}) as Record<string, any>;
    const list = c.mcpServers;
    if (list === undefined) return { status: "missing" };
    // Keep in sync with ensureArrayContainer: a defined-but-non-array shape
    // must report drifted, not missing, so diff and link agree.
    if (!Array.isArray(list)) return { status: "drifted", diff: `MCP container "mcpServers" has an unexpected shape; repair file manually` };
    const entry = list.find((s: any) => s?.name === serverName);
    if (!entry) return { status: "missing" };
    if (
      !(
        entry.type === "stdio" &&
        entry.command === expectedCommand &&
        JSON.stringify(entry.args) === JSON.stringify(expectedArgs)
      )
    ) {
      return { status: "drifted", diff: `MCP server "${serverName}" configuration mismatch` };
    }
    const names = list.map((item) => item?.name).filter((name): name is string => typeof name === "string");
    const staleKey = findStaleKey(names);
    if (staleKey) {
      return { status: "drifted", diff: `Stale per-agent MCP entry "${staleKey}" present` };
    }
    return { status: "in-sync" };
  },
};

export const adapters: Record<string, McpConfigAdapter> = {
  mcpServers: mcpServersAdapter,
  servers: serversAdapter,
  opencode: opencodeAdapter,
  array: arrayAdapter,
  commandcode: commandcodeAdapter,
};
