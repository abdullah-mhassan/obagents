import type { DatabaseType } from "../../memory/db.js";
import { createHash } from "node:crypto";
import { MemoryStore } from "../../memory/store.js";
import { agentExists, validateAgentName } from "../../vault/agent.js";
import { vaultSyncEngine } from "../../vault/sync.js";
import { normalizeProjectOption, resolveCanonicalProjectDir } from "../../vault/project.js";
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
const SECRET_FRAGMENT =
  /(["']?)(api[_-]?key|secret|passwd|password|bearer|authorization|token)\1\s*[:=]\s*(?:bearer\s+)?["']?[^\s"',;}]+["']?/gi;

function scrubSecrets(text: string): string {
  return text.replace(SECRET_FRAGMENT, "$2=[redacted]");
}

/**
 * Whether a tool outcome carries the injection-screen refusal shape
 * (`Blocked <context>: ...`). Anchored to the refusal shape — a bare
 * "blocked" substring (e.g. "task blocked by dependency") is an ordinary
 * outcome and must not trigger args redaction.
 */
function isRefusalOutcome(outcome: string): boolean {
  return /\bblocked\s+[^\s:][^:]*:/i.test(outcome);
}

/**
 * Layer-1 capture: record non-self-documenting, state-changing tool calls as
 * `source: "tool-call"` episodes. Filtered and fail-safe.
 *
 * Data-safety redaction: a refusal-shaped outcome (the injection screen's
 * `Blocked <context>: ...` shape) means the args carried text the screen
 * refused. Persisting those args would store the very text the screen
 * rejected, so the episode records the outcome plus a hash and length of the
 * args instead of the args themselves. Success/error paths keep truncated
 * args; both args and outcomes are scrubbed of credential-shaped
 * `key=value` fragments (including quoted JSON keys and bearer tokens).
 * `consolidate_agent` and `learn_skill` stay logged for audit visibility;
 * their rejections flow through this redaction rather than a skip-list entry.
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
    // Anchored to the refusal shape: only the injection screen's
    // `Blocked <context>: ...` outcome redacts the args that carried the
    // rejected text. Ordinary outcomes that merely mention blocking keep
    // their audit text.
    const truncated = isRefusalOutcome(outcome)
      ? `redacted hash=${createHash("sha256").update(argsJson).digest("hex").slice(0, 12)} chars=${argsJson.length}`
      : scrubSecrets(
          argsJson.length > TOOL_CALL_ARGS_MAX_CHARS
            ? argsJson.slice(0, TOOL_CALL_ARGS_MAX_CHARS) + "…"
            : argsJson,
        );
    const scrubbedOutcome = scrubSecrets(outcome);
    const project = toScope(projectDir);
    store.addEpisode({
      source: "tool-call",
      content: `tool=${toolName} args=${truncated} outcome=${scrubbedOutcome}`,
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
      // Per-call project override in both modes: the effective Project is
      // the override falling back to the served project. Stripped here so
      // handlers scope via servedProject (already effective + canonical)
      // instead of raw spellings. Empty, whitespace, and non-string values
      // normalize to undefined so both branches share the
      // override-fallbacks-to-served rule instead of throwing on "".
      const rawProject = peeled.project;
      const perCallProject =
        typeof rawProject === "string" && rawProject.trim() !== "" ? rawProject : undefined;
      delete peeled.project;

      let agent: string;
      let servedProject: string | undefined;
      if (options.resolveGateway) {
        const resolved = await options.resolveGateway({ targetAgent, project: perCallProject });
        agent = resolved.agent;
        // Canonical identity like the Hive roster checks: a subdirectory
        // spelling enforces the ancestor root's roster, not an empty subdir.
        // Re-resolve + re-check below so a gateway started in a subdirectory
        // cannot enforce the subdir roster while writing to the parent root.
        servedProject = resolveCanonicalProjectDir(resolved.projectDir);
      } else {
        agent = targetAgent ? validateAgentName(targetAgent) : agentName;
        // Standalone mode has no gateway to enforce the roster: the
        // effective Project (per-call override falling back to the server
        // default, normalized symmetrically via the shared helper) carries
        // the guard here, exactly like the linked branch. Bootstrap (empty
        // roster) stays open.
        const effective = normalizeProjectOption(perCallProject, options.projectDir);
        if (effective !== undefined) {
          servedProject = resolveCanonicalProjectDir(effective);
        } else {
          servedProject = undefined;
        }
      }

      if (!agentExists(agent)) {
        return errorResult(`Agent "${agent}" does not exist.`);
      }

      // Roster enforcement always runs on the effective (canonical) Project
      // in both branches: a populated roster that does not list the agent
      // rejects, so no write escapes Scope Containment via a per-call
      // override. Bootstrap (empty roster) stays open.
      if (servedProject) {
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
