import { dirname, join } from "node:path";
import type { MapperWriteOptions, MapperCleanOptions } from "../types.js";
import type { MapperDescriptor } from "./base.js";
import { fs } from "../../utils/fs.js";
import { getClaudeSettingsPath, pathResolver } from "../../utils/paths.js";
import { logger } from "../../utils/logger.js";
import { aiderDescriptor } from "./aider.js";
import { codexMcpArgs, runCodexCapture } from "../codex-cli.js";

import { parseJsonc, resolveBinaryCommand } from "../mcp.js";
import { withFileLock } from "../../utils/mutex.js";
import { getProjectMcpServerName, getProjectMcpServerArgs } from "../mcp-naming.js";
import { parse as parseTree, modify, applyEdits } from "jsonc-parser";

const CLAUDE_SETTINGS_FORMATTING = { insertSpaces: true, tabSize: 2, eol: "\n" };

/**
 * Add/remove a contextPath entry in ~/.claude/settings.json WITHOUT rewriting
 * the file through JSON.stringify: JSONC edits preserve comments, trailing
 * commas, and unrelated keys. A file that fails to parse fails the operation
 * loudly instead of silently clobbering the user's settings.
 */
async function patchClaudeContextPaths(
  action: "add" | "remove",
  filePath: string,
  dryRun?: boolean,
): Promise<void> {
  const settingsPath = getClaudeSettingsPath();
  if (dryRun) {
    // Preview path stays lock-free and side-effect-free (no lockfile
    // writes): validate readability only.
    if (!fs.existsSync(settingsPath)) return;
    parseJsonc(await fs.readFile(settingsPath, "utf8"));
    return;
  }
  // Serialize on the settings path itself: concurrent links share this global
  // file across projects, and the link/unlink operation lock does not cover
  // every flow that reaches here.
  return withFileLock(settingsPath, async () => {
  if (!fs.existsSync(settingsPath)) {
    if (action === "remove") return;
    await fs.mkdir(dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ contextPaths: [filePath] }, null, 2) + "\n", "utf8");
    return;
  }

  const raw = await fs.readFile(settingsPath, "utf8");
  // Validate first: a corrupt settings file must never be overwritten.
  parseJsonc(raw);

  let edits: ReturnType<typeof modify>;
  if (action === "add") {
    const parsed = parseJsonc(raw);
    const paths = Array.isArray(parsed.contextPaths) ? (parsed.contextPaths as string[]) : [];
    if (paths.includes(filePath)) return;
    const tree = parseTree(raw, undefined, { allowTrailingComma: true });
    if (tree) {
      const container = tree.children?.find(
        (n: import("jsonc-parser").Node) => n.type === "property" && n.children?.[0]?.value === "contextPaths",
      );
      const arrNode = container?.children?.[1];
      if (arrNode && arrNode.type === "array") {
        edits = modify(raw, ["contextPaths", -1], filePath, { formattingOptions: CLAUDE_SETTINGS_FORMATTING });
      } else {
        edits = modify(raw, ["contextPaths"], [filePath], { formattingOptions: CLAUDE_SETTINGS_FORMATTING });
      }
    } else {
      edits = modify(raw, ["contextPaths"], [filePath], { formattingOptions: CLAUDE_SETTINGS_FORMATTING });
    }
  } else {
    const parsed = parseJsonc(raw);
    const paths = Array.isArray(parsed.contextPaths) ? (parsed.contextPaths as string[]) : [];
    if (!paths.includes(filePath)) return;
    const idx = paths.indexOf(filePath);
    edits = modify(raw, ["contextPaths", idx], undefined, { formattingOptions: CLAUDE_SETTINGS_FORMATTING });
  }
  const outputText = applyEdits(raw, edits);
  await fs.writeFile(settingsPath, outputText, "utf8");
  });
}

const CURSOR_FRONTMATTER = `---
description: OB Agents injected context
globs: "**/*"
alwaysApply: true
---`;

const OPENCODE_FRONTMATTER = `---
description: OB Agents injected context for OpenCode
alwaysApply: true
---`;

export async function runCodexMcp(
  args: string[],
  cwd: string = process.cwd(),
): Promise<void> {
  await runCodexCapture(args, cwd);
}

/**
 * Whether a `codex mcp get` failure diagnostic means "already absent".
 * Anchored to registry phrasing only: the diagnostic must name the
 * server/entry/registration alongside an absence word. Transient failures
 * ("no response", "socket hang up", timeouts, connection errors) never match,
 * so they are never misclassified as already-absent success — the outcome
 * stays unknown and the original removal failure surfaces instead.
 */
export function isCodexAbsenceDiagnostic(text: string): boolean {
  return (
    /\bno\s+(such\s+)?(mcp\s+)?servers?\b/i.test(text) ||
    /\bunknown\s+(mcp\s+)?servers?\b/i.test(text) ||
    /\bservers?\b[^.]{0,60}\b(not\s+found|does\s+not\s+exist|not\s+registered|is\s+not\s+registered|missing|absent)\b/i.test(
      text,
    ) ||
    /\b(entr|registration)[a-z]*\b[^.]{0,60}\b(not\s+found|does\s+not\s+exist|missing|absent|unknown)\b/i.test(
      text,
    )
  );
}

/**
 * Whether an error means the `codex` binary itself is missing. Uses the
 * process spawn error code — never a message substring — so stderr that
 * mentions ENOENT for other reasons (a helper failing to find its own
 * resource) does not mask orphan entries as "nothing to remove".
 */
function isMissingCodexBinaryError(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === "ENOENT";
}

/**
 * Remove one Codex MCP registration, treating "already absent" as success:
 * when `remove` fails, a follow-up `get` distinguishes a missing entry
 * (resolve cleanly) from a real removal failure (rethrow, preserving BOTH
 * the remove diagnostic and the follow-up get diagnostic). A `get` that
 * fails for infrastructure reasons (transient spawn error) must NOT mask the
 * original removal failure — except a missing `codex` binary (spawn ENOENT
 * error code), where there is nothing this host can remove or verify: warn
 * and continue so unlinking does not fail purely for lacking an external CLI.
 */
export async function removeCodexRegistration(serverName: string, projectDir: string): Promise<void> {
  let removeError: unknown;
  try {
    const args = await codexMcpArgs(["mcp", "remove", serverName], projectDir);
    await runCodexMcp(args, projectDir);
    return;
  } catch (err) {
    removeError = err;
  }
  const message = removeError instanceof Error ? removeError.message : String(removeError);
  if (isMissingCodexBinaryError(removeError)) {
    logger.warning(
      `Codex CLI not available; skipping removal of "${serverName}" (entry may remain — reinstall the CLI and retry unlink to verify).`,
    );
    return;
  }
  try {
    const getArgs = await codexMcpArgs(["mcp", "get", serverName], projectDir);
    await runCodexMcp(getArgs, projectDir);
  } catch (getErr) {
    const getMsg = getErr instanceof Error ? getErr.message : String(getErr);
    // Only an absence-shaped `get` failure means "already absent" (anchored
    // registry phrasing — see isCodexAbsenceDiagnostic). Anything else
    // (transient errors) leaves the removal outcome unknown, so surface the
    // original removal error instead of a success.
    if (isCodexAbsenceDiagnostic(getMsg)) {
      return;
    }
    if (isMissingCodexBinaryError(getErr)) {
      logger.warning(
        `Codex CLI not available; skipping verification of removal of "${serverName}" (entry may remain — reinstall the CLI and retry unlink to verify).`,
      );
      return;
    }
    const both = `Codex MCP removal failed: ${message}; verification also failed: ${getMsg}`;
    logger.error(both);
    throw new Error(both);
  }
  const both = `Codex MCP removal failed: ${message}; verification showed the entry is still registered`;
  logger.error(both);
  throw new Error(both);
}

/**
 * Best-effort retirement of the legacy bare `obagents` Codex entry, managed
 * only: the entry is removed solely when `mcp get` shows wiring we wrote
 * (our binary or a `serve` invocation). A foreign user server that happens
 * to share the name is preserved with a warning, an already-absent entry
 * resolves cleanly, and a transient probe failure preserves the entry rather
 * than removing blind. Never throws for preservation outcomes; only a
 * genuine removal failure propagates (callers already treat this as
 * best-effort and warn).
 */
export async function retireCodexBareEntry(projectDir: string, ourCommand: string): Promise<void> {
  let listing: string;
  try {
    const getArgs = await codexMcpArgs(["mcp", "get", "obagents"], projectDir);
    listing = await runCodexCapture(getArgs, projectDir);
  } catch (err) {
    if (isMissingCodexBinaryError(err)) {
      logger.warning(`Codex CLI not available; skipping retirement of the legacy "obagents" entry.`);
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (isCodexAbsenceDiagnostic(msg)) return; // Already absent: nothing to retire.
    logger.warning(
      `Legacy Codex MCP entry "obagents" could not be verified (${msg}); preserving entry.`,
    );
    return;
  }
  const hasOurCommand = listing.split(/[\s"']+/).includes(ourCommand);
  const hasServePin = /(^|[\s"'])serve([\s"']|$)/m.test(listing);
  if (hasOurCommand && hasServePin) {
    await removeCodexRegistration("obagents", projectDir);
    return;
  }
  logger.warning(`Legacy Codex MCP entry "obagents" detected in Codex configuration. Preserving entry.`);
}

export const DESCRIPTORS: MapperDescriptor[] = [
  {
    key: "cursor",
    name: "Cursor",
    relativePath: ".cursor/rules/obagents.mdc",
    frontmatter: CURSOR_FRONTMATTER,
    owned: true,
    mcp: {
      configPath: () => pathResolver.getCursorMcpPath(),
      format: "mcpServers",
    },
  },
  {
    key: "windsurf",
    name: "Windsurf",
    relativePath: ".windsurfrules",
    mcp: {
      configPath: () => pathResolver.getWindsurfMcpPath(),
      format: "mcpServers",
    },
  },
  {
    key: "roo",
    name: "Roo Code",
    relativePath: ".roo/rules/00-obagents.md",
    owned: true,
    mcp: {
      configPath: () => pathResolver.getRooMcpPath(),
      format: "mcpServers",
    },
  },
  {
    key: "continue",
    name: "Continue",
    relativePath: ".continue/rules/00-obagents.md",
    owned: true,
    mcp: {
      configPath: () => pathResolver.getContinueMcpPath(),
      format: "array",
    },
  },
  {
    key: "copilot",
    name: "GitHub Copilot",
    relativePath: ".github/copilot-instructions.md",
    mcp: {
      configPath: () => pathResolver.getCopilotMcpPath(),
      format: "servers",
    },
  },
  {
    key: "claude-code",
    name: "Claude Code",
    relativePath: "CLAUDE.md",
    mcp: {
      configPath: () => pathResolver.getClaudeCodeMcpPath(),
      format: "mcpServers",
    },
    afterWrite: async (projectDir: string, agentName: string, options?: MapperWriteOptions) => {
      if (options?.dryRun) return;
      const filePath = join(projectDir, "CLAUDE.md");
      await patchClaudeContextPaths("add", filePath, options?.dryRun);
    },
    afterClean: async (projectDir: string, options?: MapperCleanOptions) => {
      const filePath = join(projectDir, "CLAUDE.md");
      await patchClaudeContextPaths("remove", filePath, options?.dryRun);
    },
  },
  {
    key: "generic",
    name: "Generic (AGENT.md)",
    relativePath: "AGENT.md",
    owned: true,
    passive: true,
  },
  {
    key: "opencode",
    name: "OpenCode CLI",
    relativePath: ".opencode/AGENTS.md",
    frontmatter: OPENCODE_FRONTMATTER,
    owned: true,
    mcp: {
      configPath: () => pathResolver.getOpenCodeMcpPath(),
      format: "opencode",
    },
  },
  {
    key: "codex",
    name: "Codex CLI",
    relativePath: ".codex/AGENTS.md",
    owned: true,
    checkDrift: async (projectDir: string) => {
      const serverName = getProjectMcpServerName(projectDir);
      try {
        const args = await codexMcpArgs(["mcp", "get", serverName], projectDir);
        await runCodexMcp(args, projectDir);
        return { status: "in-sync" };
      } catch {
        return { status: "missing", diff: `Codex MCP server '${serverName}' is not registered` };
      }
    },
    afterWrite: async (projectDir: string, agentName: string, options?: MapperWriteOptions) => {
      if (!options?.dryRun) {
        const bin = resolveBinaryCommand();
        const serverName = getProjectMcpServerName(projectDir);
        try {
          const args = await codexMcpArgs(
            ["mcp", "add", serverName, "--", bin, ...getProjectMcpServerArgs(projectDir)],
            projectDir,
          );
          await runCodexMcp(args, projectDir);
        } catch (err) {
          const msg =
            err instanceof Error ? err.message : String(err);
          logger.error(`Codex MCP registration failed: ${msg}`);
          throw new Error(`Codex MCP registration failed: ${msg}`);
        }
      }
    },
    afterClean: async (projectDir: string, options?: MapperCleanOptions) => {
      if (options?.dryRun) return;
      // The Codex entry is per-project and shared by the project's roster:
      // keep it while another linked agent still needs it (unless forced).
      if (!options?.forceCleanMcp && options?.otherAgentHasTarget) return;
      const serverName = getProjectMcpServerName(projectDir);
      await removeCodexRegistration(serverName, projectDir);
      // Best-effort: retire the pre-per-project bare entry older versions
      // registered — managed entries only, so a foreign user server that
      // happens to share the name survives. A failure here must not fail the
      // unlink itself.
      try {
        await retireCodexBareEntry(projectDir, resolveBinaryCommand());
      } catch (err) {
        logger.warning(
          `Legacy Codex MCP entry "obagents" could not be removed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  },
  {
    key: "kilo",
    name: "Kilo",
    relativePath: ".kilo/AGENTS.md",
    owned: true,
    mcp: {
      configPath: (projectDir) => join(projectDir, "kilo.json"),
      format: "mcpServers",
    },
  },
  {
    key: "grok",
    name: "Grok Build",
    relativePath: ".grok/AGENTS.md",
    owned: true,
    mcp: {
      configPath: (projectDir) => join(projectDir, ".grok", "mcp.json"),
      format: "mcpServers",
    },
  },
  {
    key: "qwen",
    name: "Qwen Code",
    relativePath: ".qwen/AGENTS.md",
    owned: true,
    mcp: {
      configPath: (projectDir) => join(projectDir, ".qwen", "settings.json"),
      format: "mcpServers",
    },
  },
  {
    key: "pi",
    name: "Pi Agent",
    relativePath: ".pi/AGENTS.md",
    owned: true,
    mcp: {
      configPath: (projectDir) => join(projectDir, ".pi", "mcp.json"),
      format: "mcpServers",
    },
  },
  {
    key: "swe-agent",
    name: "SWE-Agent",
    relativePath: "swe_agent_instructions.md",
    passive: true,
  },
  {
    key: "antigravity",
    name: "Antigravity CLI",
    relativePath: "AGENTS.md",
    owned: false,
    mcp: {
      configPath: () => pathResolver.getAntigravityMcpPath(),
      format: "mcpServers",
    },
  },
  {
    key: "command-code",
    name: "Command Code",
    relativePath: "AGENTS.md",
    owned: false,
    mcp: {
      configPath: () => pathResolver.getCommandCodeMcpPath(),
      format: "commandcode",
    },
  },
  aiderDescriptor,
];
