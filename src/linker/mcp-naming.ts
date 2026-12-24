import { projectVault } from "../vault/project.js";

/**
 * The single shared MCP naming rule. Every project owns one entry per
 * target config: `obagents-<12-hex project hash>`, pinned to its own
 * directory (see `getAgentMcpConfig` in `linker/engine.ts`). Link, unlink,
 * diff, and gateway status all derive the key from here — no surface may
 * hard-code a server name.
 *
 * This module is intentionally a leaf (it depends only on the ProjectVault
 * hash seam) so both `linker/mcp.ts` and `linker/engine.ts` can use it
 * without an import cycle.
 */
const PROJECT_MCP_KEY_PATTERN = /^obagents-[0-9a-f]{12}$/;

export function isProjectMcpKey(key: string): boolean {
  return PROJECT_MCP_KEY_PATTERN.test(key);
}

export function getProjectMcpServerName(projectDir: string): string {
  return `obagents-${projectVault.getProjectHash(projectDir)}`;
}

/**
 * The single shared expected-args definition: the gateway is always pinned
 * to its project. `getAgentMcpConfig` (engine.ts) composes name + args;
 * file-based writers and the Codex CLI hooks use these directly. Normalized
 * exactly like the server-name hash, so one project reached via a symlink
 * alias never yields a matching name with mismatched args.
 */
export function getProjectMcpServerArgs(projectDir: string, normalized?: string): string[] {
  return ["serve", "--project", normalized ?? projectVault.normalizeProjectPath(projectDir)];
}
