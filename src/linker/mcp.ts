import { dirname } from "node:path";
import { logger } from "../utils/logger.js";
import { fs } from "../utils/fs.js";
import { withFileLock } from "../utils/mutex.js";
import { adapters, isStaleObagentsKey, isLegacyMyagentKey } from "./adapters/mcp.js";
import { getProjectMcpServerArgs, getProjectMcpServerName, isProjectMcpKey } from "./mcp-naming.js";

export type McpFormat = "mcpServers" | "servers" | "array" | "opencode" | "commandcode";

export interface McpInjectionOptions {
  agentName: string;
  projectDir: string;
  configPath: string;
  format: McpFormat;
  action: "link" | "unlink";
  dryRun?: boolean;
  command?: string;
  args?: string[];
  serverName?: string;
  /**
   * How to treat a legacy bare `obagents` entry when writing a per-project
   * key. `"managed"` retires it only when it looks like ours (our binary or
   * `serve` args) and warns otherwise; `"all"` removes it unconditionally;
   * `"none"` leaves it alone. Defaults to `"managed"` for per-project keys.
   */
  retireLegacyBare?: "managed" | "all" | "none";
}

import { parse as parseJsoncWithErrors, parseTree, modify, applyEdits, type ParseError, type Node } from "jsonc-parser";

export function parseJsonc(raw: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const parsed = parseJsoncWithErrors(raw, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    throw new Error(`Parse error in JSONC content: error code ${errors[0]!.error}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid JSONC structure: expected an object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Shell metacharacters that must never ride into a persisted MCP `command`.
 * Path-aware: platform path characters — separators (`/`, `\`), drive
 * colons, dots, dashes, spaces, and parenthesized install roots like
 * `C:\Program Files (x86)\` — are accepted. Command substitution and
 * chaining (`$`, backtick), statement separators (`;`, `&`, `|`), redirects
 * (`<`, `>`), expansions (`*`, `?`, `~`, `!`, `#`, `{`, `}`), and control
 * characters are refused. Persisted commands are spawned directly by MCP
 * clients (no shell), so a bare path is always sufficient.
 */
// eslint-disable-next-line no-control-regex -- NUL refusal is intentional: persisted commands must never contain it.
const UNSAFE_COMMAND_CHARS = /[;&|$`\n\r!{}<>*?~#\u0000]/;

export function assertSafeMcpCommand(cmd: string, source: string): void {
  if (typeof cmd !== "string" || cmd.trim().length === 0 || UNSAFE_COMMAND_CHARS.test(cmd)) {
    throw new Error(
      `Refusing to use ${source} as the MCP server command: it contains shell metacharacters or is empty (got "${cmd}").`,
    );
  }
}

export function resolveBinaryCommand(): string {
  if (process.env.OBAGENTS_BIN) {
    const cmd = process.env.OBAGENTS_BIN;
    assertSafeMcpCommand(cmd, "OBAGENTS_BIN");
    return cmd;
  }
  const arg1 = process.argv[1];
  if (arg1) {
    const isOwnBinary =
      arg1.endsWith("/ob") ||
      arg1.endsWith("\\ob") ||
      arg1.endsWith("/obagents") ||
      arg1.endsWith("\\obagents") ||
      arg1.endsWith("ob.exe") ||
      arg1.endsWith("obagents.exe") ||
      arg1.endsWith("ob.cmd") ||
      arg1.endsWith("obagents.cmd");
    if (isOwnBinary) {
      assertSafeMcpCommand(arg1, "process binary path");
      return arg1;
    }
    if (!arg1.endsWith(".js") && !arg1.endsWith(".ts") && !arg1.includes("vitest")) {
      assertSafeMcpCommand(arg1, "process binary path");
      return arg1;
    }
  }
  return "obagents";
}

const formatJsonPathMap: Record<Exclude<McpFormat, "array">, {
  getPath: (name: string) => string[];
  getValue: (cmd: string, args: string[]) => unknown;
}> = {
  mcpServers: {
    getPath: (name) => ["mcpServers", name],
    getValue: (cmd, args) => ({ command: cmd, args }),
  },
  servers: {
    getPath: (name) => ["servers", name],
    getValue: (cmd, args) => ({ type: "stdio", command: cmd, args }),
  },
  opencode: {
    getPath: (name) => ["mcp", name],
    getValue: (cmd, args) => ({ type: "local", command: [cmd, ...args], cwd: "." }),
  },
  commandcode: {
    getPath: (name) => ["mcpServers", name],
    getValue: (cmd, args) => ({ transport: "stdio", command: cmd, args }),
  },
};

const JSONC_FORMATTING = { insertSpaces: true, tabSize: 2, eol: "\n" };

function findArrayNode(raw: string, key: string): Node | undefined {
  const root = parseTree(raw, undefined, { allowTrailingComma: true });
  if (!root) return undefined;
  const keyNode = root.children?.find((n) => n.type === "property" && n.children?.[0]?.value === key);
  const arrayNode = keyNode?.children?.[1];
  return arrayNode && arrayNode.type === "array" ? arrayNode : undefined;
}

function findArrayEntryIndex(arrayNode: Node, name: string): number {
  return (arrayNode.children ?? []).findIndex((el: Node) => {
    if (el.type !== "object") return false;
    const nameProp = el.children?.find((p) => p.type === "property" && p.children?.[0]?.value === "name");
    return nameProp?.children?.[1]?.value === name;
  });
}

type BareRetireMode = "managed" | "all" | "none";

function resolveBareRetireMode(
  serverName: string,
  explicit?: BareRetireMode,
): BareRetireMode {
  if (explicit) return explicit;
  // Per-project keys supersede the legacy bare `obagents` entry (one global
  // key that every link overwrote): retire ours, preserve anything foreign.
  if (isProjectMcpKey(serverName)) return "managed";
  return "none";
}

/**
 * Whether a bare `obagents` entry looks like wiring we wrote: our binary,
 * or a `serve` invocation. Foreign entries (a user's own server that happens
 * to share the name) are never touched.
 */
function bareEntryLooksManaged(entry: unknown, ourCommand: string): boolean {
  if (!entry || typeof entry !== "object") return false;
  const record = entry as Record<string, unknown>;
  const rawCommand = record.command;
  const command = typeof rawCommand === "string"
    ? rawCommand
    : Array.isArray(rawCommand) && typeof rawCommand[0] === "string"
      ? rawCommand[0]
      : undefined;
  const rawArgs = record.args;
  const args = Array.isArray(rawArgs)
    ? rawArgs
    : Array.isArray(rawCommand)
      ? rawCommand.slice(1)
      : undefined;
  if (command === ourCommand) return true;
  return Array.isArray(args) && args[0] === "serve";
}

/**
 * Retire the legacy bare `obagents` entry from raw JSONC text, preserving
 * comments via jsonc-parser edits. Returns the (possibly unchanged) text.
 */
function retireBareFromJsoncText(
  currentContent: string,
  containerKey: string,
  serverCommand: string,
  mode: BareRetireMode,
): string {
  if (mode === "none") return currentContent;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonc(currentContent);
  } catch {
    return currentContent;
  }
  const container = parsed[containerKey];
  if (!container || typeof container !== "object" || Array.isArray(container)) return currentContent;
  const entry = (container as Record<string, unknown>)["obagents"];
  if (entry === undefined) return currentContent;
  if (mode === "all" || bareEntryLooksManaged(entry, serverCommand)) {
    const edits = modify(currentContent, [containerKey, "obagents"], undefined, {
      formattingOptions: JSONC_FORMATTING,
    });
    return applyEdits(currentContent, edits);
  }
  logger.warning(`Legacy MCP entry "obagents" detected in MCP configuration. Preserving entry.`);
  return currentContent;
}

function retireBareFromArrayText(
  currentContent: string,
  serverCommand: string,
  mode: BareRetireMode,
): string {
  if (mode === "none") return currentContent;
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonc(currentContent);
  } catch {
    return currentContent;
  }
  const list = parsed.mcpServers;
  if (!Array.isArray(list)) return currentContent;
  const index = list.findIndex((s: any) => s?.name === "obagents");
  if (index < 0) return currentContent;
  if (mode === "all" || bareEntryLooksManaged(list[index], serverCommand)) {
    const edits = modify(currentContent, ["mcpServers", index], undefined, {
      formattingOptions: JSONC_FORMATTING,
    });
    return applyEdits(currentContent, edits);
  }
  logger.warning(`Legacy MCP entry "obagents" detected in MCP configuration. Preserving entry.`);
  return currentContent;
}

export async function manageMcpConfig(options: McpInjectionOptions): Promise<void> {
  const { agentName, projectDir, configPath, format, action, dryRun, command, args, serverName: nameOverride, retireLegacyBare: retireExplicit } = options;

  let config: Record<string, unknown> = {};
  let rawContent: string | null = null;

  if (fs.existsSync(configPath)) {
    rawContent = await fs.readFile(configPath, "utf8");
    try {
      config = parseJsonc(rawContent);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to parse MCP configuration file at ${configPath}: ${errMsg}`);
    }
  }

  // The default entry is per-project (see getAgentMcpConfig in engine.ts):
  // every project owns `obagents-<hash>` pinned to its own directory, so
  // linking project B never overwrites project A's routing.
  const serverName = nameOverride || (projectDir ? getProjectMcpServerName(projectDir) : "obagents");
  const serverCommand = command || resolveBinaryCommand();
  // Every persisted command passes the one path-aware safety predicate,
  // whatever its source: the environment override and the process-path
  // fallback arrive via resolveBinaryCommand, and an explicit caller-supplied
  // override is validated here before it can reach any config file.
  assertSafeMcpCommand(serverCommand, command ? "caller-supplied MCP server command" : "resolved MCP server command");
  // When the caller provides explicit args, leave them untouched. Only when args
  // falls back to the default (not provided) and a projectDir is known do we pin
  // the MCP gateway to that project via --project, so it isn't resolved from the
  // gateway's launch CWD.
  const serverArgs = args || (projectDir ? getProjectMcpServerArgs(projectDir) : ["serve"]);

  const retireMode = resolveBareRetireMode(serverName, retireExplicit);

  const adapter = adapters[format];
  if (!adapter) {
    // A missing adapter means MCP wiring silently never happened while the
    // markdown block was written — a false "linked" success. Fail instead.
    throw new Error(`No MCP config adapter found for format "${format}".`);
  }

  // A legacy bare entry can only exist when a config file already exists,
  // and then the raw-text paths below own the write — retirement happens
  // there. Fresh files start from an empty object, so the adapter-path copy
  // needs no retirement.

  // Computed inside the write lock below from freshly read content; the
  // validation read above stays lock-free so corrupt files fail fast without
  // contending with real writers.
  let updatedConfig: Record<string, unknown> = {};
  if (dryRun && action === "link") {
    // Validate container shape on a clone (no write/lock) so `link --dry-run`
    // agrees with a real link instead of passing corrupt shapes it would
    // later refuse.
    adapter.inject(structuredClone(config), serverName, serverCommand, serverArgs);
  }

  if (!dryRun) {
    // Serialize global-config writers on the config path itself: concurrent
    // links to different projects share these files, and the link/unlink
    // operation lock does not cover gateway-only flows. Re-read under the
    // lock so a contender's write between our validation read above and this
    // write cannot be clobbered with stale content.
    await withFileLock(configPath, async () => {
    if (fs.existsSync(configPath)) {
      rawContent = await fs.readFile(configPath, "utf8");
      try {
        config = parseJsonc(rawContent);
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        throw new Error(`Failed to parse MCP configuration file at ${configPath}: ${errMsg}`);
      }
    } else {
      rawContent = null;
      config = {};
    }
    if (action === "link") {
      updatedConfig = adapter.inject(config, serverName, serverCommand, serverArgs);
    } else {
      updatedConfig = adapter.retract(config, serverName, agentName);
    }
    await fs.mkdir(dirname(configPath), { recursive: true });

    let writtenWithJsonc = false;
    let skipWrite = false;
    if (rawContent && format in formatJsonPathMap) {
      const formatSpec = formatJsonPathMap[format as keyof typeof formatJsonPathMap];
      const containerKey =
        format === "mcpServers" || format === "commandcode" ? "mcpServers" : format === "servers" ? "servers" : "mcp";
      let currentContent = rawContent;

      if (action === "link") {
        const root = parseTree(currentContent, undefined, { allowTrailingComma: true });
        if (!root || root.type !== "object") {
          throw new Error(`Failed to parse MCP configuration file at ${configPath}: content is not valid JSONC`);
        }
        // Note: unreachable when parseJsonc above succeeded; kept as fail-closed invariant.
        {
          const containerNode = root.children?.find((n) => n.type === "property" && n.children?.[0]?.value === containerKey);
          const objNode = containerNode?.children?.[1];
          if (objNode && objNode.type === "object") {
            const staleKeys: string[] = [];
            for (const prop of objNode.children ?? []) {
              const k = prop.children?.[0]?.value;
              if (typeof k === "string") {
                if (isStaleObagentsKey(k)) {
                  staleKeys.push(k);
                } else if (isLegacyMyagentKey(k)) {
                  logger.warning(`Legacy MCP entry "${k}" detected in MCP configuration at ${configPath}. Preserving entry.`);
                }
              }
            }
            for (const k of staleKeys) {
              const edits = modify(currentContent, [containerKey, k], undefined, { formattingOptions: JSONC_FORMATTING });
              currentContent = applyEdits(currentContent, edits);
            }
          }
        }
      }

      const jsonPath = formatSpec.getPath(serverName);
      // Retire the legacy bare entry (managed or all) before writing our own
      // per-project key, on both link and unlink.
      currentContent = retireBareFromJsoncText(currentContent, containerKey, serverCommand, retireMode);
      const newValue = action === "link" ? formatSpec.getValue(serverCommand, serverArgs) : undefined;
      const edits = modify(currentContent, jsonPath, newValue, { formattingOptions: JSONC_FORMATTING });
      const outputText = applyEdits(currentContent, edits);
      await fs.writeFile(configPath, outputText, "utf8");
      writtenWithJsonc = true;
    } else if (rawContent && format === "array") {
      let currentContent = rawContent;

      if (action === "link") {
        const arrayNode = findArrayNode(currentContent, "mcpServers");
        if (arrayNode) {
          const staleIndices: number[] = [];
          (arrayNode.children ?? []).forEach((el: Node, index: number) => {
            if (el.type === "object") {
              const nameProp = el.children?.find((p) => p.type === "property" && p.children?.[0]?.value === "name");
              const nameVal = nameProp?.children?.[1]?.value;
              if (typeof nameVal === "string") {
                if (isStaleObagentsKey(nameVal)) {
                  staleIndices.push(index);
                } else if (isLegacyMyagentKey(nameVal)) {
                  logger.warning(`Legacy MCP entry "${nameVal}" detected in MCP configuration at ${configPath}. Preserving entry.`);
                }
              }
            }
          });

          for (let i = staleIndices.length - 1; i >= 0; i--) {
            const idx = staleIndices[i]!;
            const edits = modify(currentContent, ["mcpServers", idx], undefined, { formattingOptions: JSONC_FORMATTING });
            currentContent = applyEdits(currentContent, edits);
          }
        }
      }

      const arrayNode = findArrayNode(currentContent, "mcpServers");
      if (arrayNode) {
        // Retire the legacy bare entry before writing our own per-project key.
        currentContent = retireBareFromArrayText(currentContent, serverCommand, retireMode);
        const refreshedNode = findArrayNode(currentContent, "mcpServers");
        const index = refreshedNode ? findArrayEntryIndex(refreshedNode, serverName) : -1;
        if (index >= 0 || action === "link") {
          // Explicit append index: jsonc-parser documents `-1` for append,
          // but an explicit length keeps the entry even if that ever changes.
          const appendIndex = refreshedNode ? (refreshedNode.children?.length ?? 0) : 0;
          const jsonPath = index >= 0 ? ["mcpServers", index] : ["mcpServers", appendIndex];
          const newValue =
            action === "link"
              ? { name: serverName, type: "stdio", command: serverCommand, args: serverArgs }
              : undefined;
          const edits = modify(currentContent, jsonPath, newValue, { formattingOptions: JSONC_FORMATTING });
          const outputText = applyEdits(currentContent, edits);
          await fs.writeFile(configPath, outputText, "utf8");
          writtenWithJsonc = true;
        } else {
          logger.warning(
            `MCP unlink: entry "${serverName}" not found in ${configPath} — nothing to remove.`,
          );
          skipWrite = true;
        }
      } else if (action === "unlink") {
        logger.warning(
          `MCP unlink: no "mcpServers" array found in ${configPath} — nothing to remove.`,
        );
        skipWrite = true;
      } else {
        // Link into a config with no "mcpServers" array yet: create the
        // container with a JSONC edit so comments and unrelated keys survive
        // (stringifying would strip them).
        currentContent = retireBareFromArrayText(currentContent, serverCommand, retireMode);
        const edits = modify(
          currentContent,
          ["mcpServers", 0],
          { name: serverName, type: "stdio", command: serverCommand, args: serverArgs },
          { formattingOptions: JSONC_FORMATTING },
        );
        await fs.writeFile(configPath, applyEdits(currentContent, edits), "utf8");
        writtenWithJsonc = true;
      }
    }

    if (!writtenWithJsonc && !skipWrite) {
      if (rawContent) {
        // An existing file that reached here has a shape no writer path
        // handled: rewriting it via JSON.stringify would strip comments and
        // unrelated keys. Fail loudly instead of clobbering user settings.
        throw new Error(`Refusing to rewrite MCP configuration file at ${configPath}: unrecognized structure; preserving user content.`);
      }
      await fs.writeFile(configPath, JSON.stringify(updatedConfig, null, 2) + "\n", "utf8");
    }

    logger.success(`[MCP] ${action === "link" ? "Added" : "Removed"} ${serverName} in ${configPath}`);
    });
  }
}
