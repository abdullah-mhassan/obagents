import { relative, isAbsolute } from "node:path";
import { agentExists, validateAgentName } from "../vault/agent.js";
import { normalizeProjectPath } from "../vault/project.js";
import { vaultSyncEngine } from "../vault/sync.js";

export interface GatewayResolution {
  agent: string;
  projectDir: string;
}

export interface GatewayResolveArgs {
  targetAgent?: string;
  project?: string;
  /** Permit an empty roster (bootstrap operations like link_agent). */
  allowEmptyRoster?: boolean;
}

export interface GatewayContext {
  cwd: string;
  resolve(args: GatewayResolveArgs): Promise<GatewayResolution>;
}

/**
 * The gateway serves ONE project tree: the directory it was started in.
 * Client-supplied `project` values are constrained to that tree (the startup
 * project or its subdirectories) so a tool call can never spoof another
 * project's memory or inject files into an arbitrary directory.
 *
 * Paths are canonicalized with the shared ProjectVault seam
 * (`normalizeProjectPath`: symlink-resolving with a lexical fallback) so
 * containment decisions and project-tag hashing agree on one canonical form.
 */
function canonicalForContainment(p: string): string {
  return normalizeProjectPath(p);
}

export function createGatewayContext(cwd: string): GatewayContext {
  const startupProject = canonicalForContainment(cwd);
  return {
    cwd: startupProject,
    async resolve(args) {
      const requested = canonicalForContainment(args.project ?? startupProject);

      if (!isInside(startupProject, requested)) {
        throw new Error(
          `Project "${requested}" is outside the gateway's project tree "${startupProject}". ` +
            `The gateway can only serve its startup project and subdirectories.`,
        );
      }

      const projectDir = requested;
      const roster = await vaultSyncEngine.getAgentsForProject(projectDir);
      if (roster.length === 0 && !args.allowEmptyRoster) {
        throw new Error(
          `No agents are linked to project "${projectDir}". Run: obagents link <agent> --target <tool>`,
        );
      }

      let agent: string;
      if (args.targetAgent) {
        agent = validateAgentName(args.targetAgent);
        if (roster.length > 0 && !roster.includes(agent)) {
          throw new Error(
            `Agent "${agent}" is not linked to project "${projectDir}". Linked agents: ${roster.join(", ")}`,
          );
        }
      } else {
        const active = await vaultSyncEngine.getActiveAgentForProject(projectDir);
        agent = active ?? roster[0] ?? "";
        // Same membership check on the default path: a stale Active Runtime
        // Agent entry pointing outside the roster must not silently serve
        // another scope's memory.
        if (agent && roster.length > 0 && !roster.includes(agent)) {
          throw new Error(
            `Agent "${agent}" is not linked to project "${projectDir}". Linked agents: ${roster.join(", ")}`,
          );
        }
      }

      if (agent && !agentExists(agent)) {
        throw new Error(`Agent "${agent}" does not exist. Run: obagents create ${agent}`);
      }

      return { agent, projectDir };
    },
  };
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
