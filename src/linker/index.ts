/**
 * Canonical import surface for the linker API.
 *
 * All code (commands, MCP layer, tests) should import the linker internals
 * from here instead of reaching into deep modules. The marker/block helpers
 * re-exported from ./blocks.js are the single source of truth for
 * linked-form content.
 */
export {
  TargetAdapterEngine,
  targetAdapterEngine,
  unifiedDiff,
  getAgentMcpConfig,
  type DriftStatus,
} from "./engine.js";
export * from "./blocks.js";
export type {
  AdapterResult,
  MapperResult,
  MapperWriteOptions,
  MapperCleanOptions,
  McpServerConfig,
  LinkContext,
  DriftCheckResult,
  TargetAdapter,
  CompiledAgent,
} from "./types.js";
export { manageMcpConfig, resolveBinaryCommand } from "./mcp.js";
