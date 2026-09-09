import { dirname, join } from "node:path";
import type { MapperWriteOptions, MapperCleanOptions } from "../types.js";
import type { MapperDescriptor } from "./base.js";
import { fs } from "../../utils/fs.js";
import { getClaudeSettingsPath, pathResolver } from "../../utils/paths.js";
import { logger } from "../../utils/logger.js";
import { aiderDescriptor } from "./aider.js";
import { codexMcpArgs, runCodexCapture } from "../codex-cli.js";

import { parseJsonc, resolveBinaryCommand } from "../mcp.js";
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
  if (!fs.existsSync(settingsPath)) {
    if (action === "remove" || dryRun) return;
    await fs.mkdir(dirname(settingsPath), { recursive: true });
    await fs.writeFile(settingsPath, JSON.stringify({ contextPaths: [filePath] }, null, 2) + "\n", "utf8");
    return;
  }

  const raw = await fs.readFile(settingsPath, "utf8");
  // Validate first: a corrupt settings file must never be overwritten.
  parseJsonc(raw);

  if (dryRun) return;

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
      try {
        const args = await codexMcpArgs(["mcp", "get", "obagents"], projectDir);
        await runCodexMcp(args, projectDir);
        return { status: "in-sync" };
      } catch {
        return { status: "missing", diff: "Codex MCP server 'obagents' is not registered" };
      }
    },
    afterWrite: async (projectDir: string, agentName: string, options?: MapperWriteOptions) => {
      if (!options?.dryRun) {
        const bin = resolveBinaryCommand();
        try {
          const args = await codexMcpArgs(
            ["mcp", "add", "obagents", "--", bin, "serve"],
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
    afterClean: async (_projectDir: string, _options?: MapperCleanOptions) => {
      // User-scope Codex gateway is preserved when unlinking an agent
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
