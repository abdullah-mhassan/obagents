import type { DatabaseType } from "../../memory/db.js";
import { createHash } from "node:crypto";
import { MemoryStore } from "../../memory/store.js";
import { agentExists, validateAgentName } from "../../vault/agent.js";
import { vaultSyncEngine } from "../../vault/sync.js";
import { TOOL_CALL_LOG_SKIP, TOOL_CALL_ARGS_MAX_CHARS } from "../../utils/constants.js";
import { encodeProjectTag, toScope } from "../../memory/project-tag.js";

export type ToolContent = { type: "text"; text: string };

export function textResult(text: string): { content: ToolContent[] } {
  return { content: [{ type: "text" as const, text }] };
}

export function jsonResult(data: unknown): { content: ToolContent[] } {
  return textResult(JSON.stringify(data));
}

export function errorResult(message: string): { content: ToolContent[]; isError: true } {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ success: false, error: message }) }],
    isError: true,
  };
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Coerce an optional MCP boolean to strict `boolean | undefined`.
 * Zod optional booleans already arrive as such, but gateway/MCP transports
 * may supply null/absent; centralizes the `typeof === "boolean"` guard so
 * search/consult flag passthroughs don't duplicate it per tool.
 */
export function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

export interface RegisterToolsOptions {
  db?: DatabaseType;
  store?: MemoryStore;
  projectDir?: string;
  resolveGateway?: (args: { targetAgent?: string; project?: string; allowEmptyRoster?: boolean }) => Promise<{ agent: string; projectDir: string }>;
}

const SKIP = new Set<string>(TOOL_CALL_LOG_SKIP);

/** Credential-shaped fragments must never persist verbatim in episodes. */
const SECRET_FRAGMENT = /(api[_-]?key|secret|token|password|passwd|bearer|authorization)\s*[:=]\s*\S+/gi;

function scrubSecrets(text: string): string {
  return text.replace(SECRET_FRAGMENT, "$1=[redacted]");
}

/**
 * Layer-1 capture: record non-self-documenting, state-changing tool calls as
 * `source: "tool-call"` episodes. Filtered and fail-safe.
 *
 * Data-safety redaction: a blocked outcome (case-insensitive `blocked`
 * match) means the args carried text the injection screen refused. Persisting
 * those args would store the very text the screen rejected, so the episode
 * records the outcome plus a hash and length of the args instead of the args
 * themselves. Success/error paths keep truncated args, scrubbed of
 * credential-shaped `key=value` fragments. `consolidate_agent` and
 * `learn_skill` stay logged for audit visibility; their rejections flow
 * through this redaction rather than a skip-list entry.
 *
 * Deliberately NOT injection-screened here: tool-call episodes are an audit
 * trail of what the agent actually did, and legitimate tool text is routinely
 * instruction-like. Content screening (assertSafeMemoryContent) lives at the
 * memory-write surfaces (update_state, learn_skill, consolidation), where a
 * rejection protects the agent's working memory without destroying audit
 * fidelity.
 */
export function logToolCall(
  store: MemoryStore,
  agentName: string,
  toolName: string,
  args: unknown,
  outcome: string,
  projectDir?: string,
): void {
  if (SKIP.has(toolName)) return;
  try {
    const argsJson = JSON.stringify(args ?? {});
    // Case-insensitive: any refusal wording (Blocked/blocked/BLOCKED, wrapped
    // or not) redacts the args that carried the rejected text.
    const truncated = /blocked/i.test(outcome)
      ? `redacted hash=${createHash("sha256").update(argsJson).digest("hex").slice(0, 12)} chars=${argsJson.length}`
      : scrubSecrets(
          argsJson.length > TOOL_CALL_ARGS_MAX_CHARS
            ? argsJson.slice(0, TOOL_CALL_ARGS_MAX_CHARS) + "…"
            : argsJson,
        );
    const project = toScope(projectDir);
    store.addEpisode({
      source: "tool-call",
      content: `tool=${toolName} args=${truncated} outcome=${outcome}`,
      tags: encodeProjectTag("tool-call", project),
    });
  } catch {
    // Capture must never break the tool it observes.
  }
}

export function withAgentContext<T>(
  agentName: string,
  toolName: string,
  options: RegisterToolsOptions,
  handler: (args: T, store: MemoryStore, servedProject: string | undefined, resolvedAgent: string) => Promise<unknown>
): (args: T) => Promise<{ content: ToolContent[]; isError?: true }> {
  return async (args: T) => {
    try {
      const raw = args as Record<string, unknown>;
      const targetAgent = raw.targetAgent as string | undefined;
      const peeled = { ...raw } as Record<string, unknown>;
      delete peeled.targetAgent;
      let project: string | undefined;
      if (options.resolveGateway) {
        project = peeled.project as string | undefined;
        delete peeled.project;
      }

      let agent: string;
      let servedProject: string | undefined;
      if (options.resolveGateway) {
        const resolved = await options.resolveGateway({ targetAgent, project });
        agent = resolved.agent;
        servedProject = resolved.projectDir;
      } else {
        agent = targetAgent ? validateAgentName(targetAgent) : agentName;
        servedProject = options.projectDir;
      }

      if (!agentExists(agent)) {
        return errorResult(`Agent "${agent}" does not exist.`);
      }

      // Standalone mode has no gateway to enforce the roster: check it here
      // so an unlinked agent's memory cannot be pulled into another project
      // via targetAgent. Bootstrap (empty roster) stays open.
      if (!options.resolveGateway && servedProject) {
        const roster = await vaultSyncEngine.getAgentsForProject(servedProject);
        if (roster.length > 0 && !roster.includes(agent)) {
          return errorResult(
            `Agent "${agent}" is not linked to project "${servedProject}". Linked agents: ${roster.join(", ")}.`,
          );
        }
      }

      const store = options.store ?? new MemoryStore(agent, options.db ? { db: options.db } : undefined);
      try {
        const result = await handler(peeled as T, store, servedProject, agent);
        logToolCall(store, agent, toolName, args, "ok", servedProject);
        return jsonResult(result);
      } catch (inner) {
        logToolCall(store, agent, toolName, args, `error: ${messageOf(inner)}`, servedProject);
        throw inner;
      } finally {
        if (!options.store) store.close();
      }
    } catch (error) {
      return errorResult(messageOf(error));
    }
  };
}
