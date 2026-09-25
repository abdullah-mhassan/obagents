import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MemoryStore } from "../../memory/store.js";
import { agentExists, createAgent, validateAgentName } from "../../vault/agent.js";
import { compileAgentContext } from "../../vault/compiler.js";
import { vaultSync, vaultSyncEngine } from "../../vault/sync.js";
import { CONSOLIDATION_TARGETS, consolidateCoreFile } from "../../memory/consolidation.js";
import { normalizeProjectOption, resolveCanonicalProjectDir, resolveHiveProjectDir } from "../../vault/project.js";
import { errorResult, jsonResult, logToolCall, messageOf, optionalBoolean, type RegisterToolsOptions } from "./utils.js";
import { CORE_TARGETS } from "../../utils/constants.js";

import { consultAgentMemory, MEMORY_ONLY_NOTE } from "../../memory/engine.js";

async function resolveLogAgent(
  servingAgent: string,
  options: RegisterToolsOptions,
): Promise<string> {
  if (!options.resolveGateway) return servingAgent;
  try {
    const resolved = await options.resolveGateway({});
    return resolved.agent;
  } catch {
    return servingAgent;
  }
}

async function runHiveAction<T>(
  servingAgent: string,
  toolName: string,
  args: T,
  options: RegisterToolsOptions,
  // Honest audit trail: tools that resolve a per-call project report it through
  // reportProject so their episode lands under the ACTING project. Actions that
  // never resolve one (e.g. create_agent) keep the server startup default.
  action: (reportProject: (projectDir: string | undefined) => void) => Promise<unknown>,
) {
  const logAgent = await resolveLogAgent(servingAgent, options);
  let logProjectDir = options.projectDir;
  const reportProject = (projectDir: string | undefined) => {
    logProjectDir = projectDir;
  };
  try {
    const result = await action(reportProject);
    const store = options.store ?? (logAgent && agentExists(logAgent) ? new MemoryStore(logAgent, options.db ? { db: options.db } : undefined) : undefined);
    if (store) {
      try {
        logToolCall(store, logAgent, toolName, args, "ok", logProjectDir);
      } finally {
        if (!options.store) store.close();
      }
    }
    return jsonResult(result);
  } catch (error) {
    const msg = messageOf(error);
    const store = options.store ?? (logAgent && agentExists(logAgent) ? new MemoryStore(logAgent, options.db ? { db: options.db } : undefined) : undefined);
    if (store) {
      try {
        logToolCall(store, logAgent, toolName, args, `error: ${msg}`, logProjectDir);
      } finally {
        if (!options.store) store.close();
      }
    }
    return errorResult(msg);
  }
}

async function resolveProjectDirAndCheckRoster(
  agent: string,
  projectParam: string | undefined,
  options: RegisterToolsOptions,
): Promise<{ projectDir: string | undefined; error?: string }> {
  if (options.resolveGateway) {
    const raw = (await options.resolveGateway({ project: projectParam })).projectDir;
    // Canonical identity for messaging and enforcement alike: a subdirectory
    // spelling must check the ancestor root's roster, not an empty subdir one.
    const projectDir = resolveCanonicalProjectDir(raw);
    const roster = await vaultSyncEngine.getAgentsForProject(projectDir);
    if (!roster.includes(agent)) {
      return {
        projectDir,
        error: `Agent "${agent}" is not linked to project "${projectDir}". Linked agents: ${roster.join(", ")}`,
      };
    }
    return { projectDir };
  }
  // Standalone mode (no gateway): the invoking process is the trust boundary.
  // An explicit project wins; otherwise fall back to the server's project.
  // The roster still applies: a populated roster that does not list the agent
  // rejects, exactly like the gateway branch. Bootstrap (empty roster) and
  // re-linking a member stay open.
  //
  // One shared normalization helper with `link_agent` below: the explicit
  // project and the server default are normalized symmetrically, then
  // resolved to the canonical identity so the roster check and every audit
  // tag agree with link enforcement.
  const projectDir = normalizeProjectOption(projectParam, options.projectDir);
  if (projectDir) {
    const canonical = resolveCanonicalProjectDir(projectDir);
    const roster = await vaultSyncEngine.getAgentsForProject(canonical);
    if (roster.length > 0 && !roster.includes(agent)) {
      return {
        projectDir: canonical,
        error: `Agent "${agent}" is not linked to project "${canonical}". Linked agents: ${roster.join(", ")}`,
      };
    }
    return { projectDir: canonical };
  }
  return { projectDir };
}

export function registerHiveTools(
  server: McpServer,
  agentName: string, // The agent running the MCP server
  options: RegisterToolsOptions = {},
): void {

  server.tool(
    "create_agent",
    "Initialize a new AI agent in the Vault. Use this to spawn a worker or a specialist for a task. Pass the agent name WITHOUT the leading '@' (e.g. name: \"odba\").",
    { name: z.string(), description: z.string() },
    async ({ name, description }) => {
      return runHiveAction(agentName, "create_agent", { name, description }, options, async () => {
        const validated = validateAgentName(name);
        const result = await createAgent(validated, { description });
        return { success: true, agent: result.name, path: result.path };
      });
    }
  );

  server.tool(
    "link_agent",
    `Assign an existing agent to a specific project workspace. This injects the agent's context into the project. projectPath defaults to the current working directory if omitted. Valid targets: [${CORE_TARGETS.join(", ")}]. Extending a non-empty roster requires extendRoster: true.`,
    { name: z.string(), targets: z.array(z.string()), projectPath: z.string().optional(), extendRoster: z.boolean().optional() },
    async ({ name, targets, projectPath, extendRoster }) => {
      return runHiveAction(agentName, "link_agent", { name, targets, projectPath, extendRoster }, options, async (reportProject) => {
        const validated = validateAgentName(name);

        // Trust boundary: the gateway may only link into its own project tree.
        // Resolve the requested project through the gateway so a model cannot
        // name an arbitrary directory and write config files into it. Linking
        // is a bootstrap operation: the project roster may legitimately be
        // empty before the first link. A symlinked projectPath is resolved to
        // its real location before containment so it cannot escape the tree.
        let projectDir: string | undefined;
        if (options.resolveGateway) {
          // The gateway owns containment: it canonicalizes (symlink-resolving)
          // before checking the startup tree, so pass the raw path through,
          // then converge on the canonical identity for the guard below.
          const resolved = await options.resolveGateway({ project: projectPath, allowEmptyRoster: true });
          projectDir = resolveCanonicalProjectDir(resolved.projectDir);
        } else {
          projectDir = resolveHiveProjectDir(projectPath, options.projectDir);
        }

        // Roster guard: pulling an unrelated agent into a populated roster
        // would grant its memory to another project via consult/read_state.
        // Bootstrap (empty roster) and re-linking a member stay open;
        // extending the roster needs the explicit extendRoster flag.
        // `projectDir` is already the canonical identity (ancestor root), so
        // this pre-check, its message, and the enforced link below all agree:
        // linkAgent falls back to the server cwd only when both the explicit
        // project and the server default are absent, which
        // `resolveHiveProjectDir` already covered.
        // The pre-check throws early with a clear message; the same rule is
        // re-enforced inside the link-graph lock (guardRoster) so concurrent
        // bootstraps cannot both slip through the check-then-act window.
        const effectiveDir = projectDir;
        reportProject(effectiveDir);
        {
          const roster = await vaultSyncEngine.getAgentsForProject(effectiveDir);
          if (roster.length > 0 && !roster.includes(validated) && extendRoster !== true) {
            throw new Error(
              `Agent "${validated}" is not linked to project "${effectiveDir}". Linked agents: ${roster.join(", ")}. Pass extendRoster: true to extend the roster.`,
            );
          }
        }

        const outcome = await vaultSync.linkAgent(validated, {
          targets,
          projectDir: effectiveDir,
          guardRoster: true,
          extendRoster,
        });
        return { success: true, outcome };
      });
    }
  );

  server.tool(
    "consolidate_agent",
    'Archive an agent\'s current MEMORY.md and replace it with a shorter summary to save context window space. Archival is scoped: pass `project` to consolidate that project\'s memory file; without it, the gateway\'s current project (or the workspace the server was started in) is used. Pass `coreFile: "USER"` to consolidate the agent-global USER.md instead (always global scope); default is `coreFile: "MEMORY"`.',
    { name: z.string(), summary: z.string(), project: z.string().optional(), userId: z.string().optional(), runId: z.string().optional(), coreFile: z.enum(CONSOLIDATION_TARGETS).optional() },
    async ({ name, summary, project, userId, runId, coreFile }) => {
      return runHiveAction(agentName, "consolidate_agent", { name, summary, project, coreFile }, options, async (reportProject) => {
        const validated = validateAgentName(name);
        // Roster check: only an agent linked to the resolved project may have
        // its memory consolidated (cross-agent write guard). Applies to both
        // core files; USER consolidation itself is always global scope.
        const { projectDir, error } = await resolveProjectDirAndCheckRoster(validated, project, options);
        if (error) throw new Error(error);
        reportProject(projectDir);
        const outcome = await consolidateCoreFile(validated, coreFile ?? "MEMORY", summary, { projectDir, store: options.store, db: options.db, userId, runId });
        return { success: true, episodeId: outcome.episodeId };
      });
    }
  );

  server.tool(
    "load_agent_context",
    "Dynamically retrieve another agent's rules, persona, and memory. This is a cheap, memory-only read (no files or web). REQUIRED: targetAgent — the agent name WITHOUT the leading '@' (e.g. targetAgent: \"odba\").",
    { targetAgent: z.string(), project: z.string().optional() },
    async ({ targetAgent, project }) => {
      try {
        const agent = validateAgentName(targetAgent);
        if (!agentExists(agent)) {
          return errorResult(`Agent "${agent}" does not exist.`);
        }
        const { projectDir, error } = await resolveProjectDirAndCheckRoster(agent, project, options);
        if (error) return errorResult(error);
        const compiled = await compileAgentContext(agent, projectDir);
        return jsonResult({ memory: compiled.content, note: MEMORY_ONLY_NOTE });
      } catch (error) {
        return errorResult(messageOf(error));
      }
    }
  );

  server.tool(
    "consult_agent",
    "Query another agent's memory deterministically to discover their past decisions. This is the ONLY reliably scoped way to read another agent's memory: a cheap, memory-only lookup scoped to that agent's vault (no files or web) — not task execution; do not escalate to a live sub-agent without user approval. Do NOT substitute a generic search_history, file reads, or web search to find another agent's memory — those aren't scoped to the agent and will miss it. For full rules + memory, use load_agent_context. REQUIRED: targetAgent — the agent name WITHOUT the leading '@' (e.g. targetAgent: \"odba\").",
    { targetAgent: z.string(), query: z.string(), limit: z.number().int().positive().max(100).optional(), top_k: z.number().int().positive().max(100).optional(), threshold: z.number().min(0).max(1).optional(), hybrid: z.boolean().optional(), project: z.string().optional(), userId: z.string().optional(), runId: z.string().optional(), metadataFilter: z.record(z.string()).optional(), unmirroredOnly: z.boolean().optional() },
    async ({ targetAgent, query, limit, top_k, threshold, hybrid, project, userId, runId, metadataFilter, unmirroredOnly }) => {
      try {
        const validated = validateAgentName(targetAgent);
        const { projectDir, error } = await resolveProjectDirAndCheckRoster(validated, project, options);
        if (error) return errorResult(error);
        const outcome = await consultAgentMemory(validated, query, { limit, top_k, threshold, hybrid: optionalBoolean(hybrid), projectDir, store: options.store, db: options.db, userId, runId, metadataFilter, unmirroredOnly: optionalBoolean(unmirroredOnly) });
        return jsonResult(outcome);
      } catch (error) {
        return errorResult(messageOf(error));
      }
    }
  );
}
