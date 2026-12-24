import { getAgentDir, getAgentsDir, isSafeAgentName } from "../utils/paths.js";
import { readRegistry } from "./registry.js";
import { getAgentMeta, type AgentMeta } from "./metadata.js";
import { writeCoreTo } from "./triad.js";
import { fs } from "../utils/fs.js";
import { MAX_AGENTS, SANITIZE_PATTERN } from "../utils/constants.js";
import { vaultGraph } from "./link-graph.js";
import { targetAdapterEngine } from "../linker/engine.js";
import { logger } from "../utils/logger.js";
import { drainJsonlQueue } from "../memory/jsonl.js";

export interface CreateAgentResult {
  name: string;
  createdAt: string;
  path: string;
  overwritten: boolean;
}

export async function createAgent(name: string, options?: { force?: boolean; description?: string; template?: string }): Promise<CreateAgentResult> {
  const validated = validateAgentName(name);
  const agentDir = getAgentDir(validated);
  const overwritten = fs.existsSync(agentDir);
  if (overwritten && !options?.force) {
    throw new Error(`Agent "${validated}" already exists. Use --force to overwrite.`);
  }

  const existing = await listAgents();
  if (existing.length >= MAX_AGENTS && !existing.some((a) => a.name === validated)) {
    throw new Error(`Maximum number of agents (${MAX_AGENTS}) reached.`);
  }

  if (overwritten && options?.force) {
    await cleanupAgentIntegrations(validated);
    // Full reset: the previous agent's deep memory (state.db, episodes.jsonl,
    // project-scoped MEMORY.md files) must not leak into the recreated agent.
    await fs.rm(agentDir, { recursive: true, force: true });
    logger.warning(`Overwriting agent "${validated}" — its deep memory has been reset.`);
  }

  await fs.mkdir(getAgentsDir(), { recursive: true });
  await writeCoreTo(agentDir, validated, options?.description || "A highly capable AI assistant.", options?.template);

  const createdAt = new Date().toISOString();
  const meta: AgentMeta = { name: validated, createdAt, links: [] };
  await vaultGraph.registerAgent(validated, meta);

  return { name: validated, createdAt, path: agentDir, overwritten };
}

export interface ListedAgent {
  name: string;
  createdAt: string;
  linkedTargets: string[];
  linkedProjects?: string[];
}

export async function listAgents(): Promise<ListedAgent[]> {
  const registry = await readRegistry();
  const agents: ListedAgent[] = [];
  for (const [name, entry] of Object.entries(registry.agents)) {
    if (!agentExists(name)) {
      continue;
    }
    const meta = await getAgentMeta(name);
    const linkedProjects = meta?.links.map((l) => l.projectDir) ?? [];
    const linkedTargets = [...new Set(meta?.links.flatMap((l) => l.targets) ?? [])];
    agents.push({
      name,
      createdAt: entry.createdAt,
      linkedTargets,
      linkedProjects,
    });
  }
  return agents;
}

export interface AgentDeletePlan {
  agent: string;
  agentDir: string;
  projects: Array<{ projectDir: string; targets: string[] }>;
}

export async function getAgentDeletePlan(name: string): Promise<AgentDeletePlan> {
  const agentDir = getAgentDir(name);
  const projectsDirs = await vaultGraph.getProjectsForAgent(name);
  const projects: Array<{ projectDir: string; targets: string[] }> = [];

  for (const projectDir of projectsDirs) {
    const targets = await vaultGraph.getTargetsForAgent(name, projectDir);
    projects.push({ projectDir, targets });
  }

  return {
    agent: name,
    agentDir,
    projects,
  };
}

async function cleanupAgentIntegrations(name: string): Promise<void> {
  const plan = await getAgentDeletePlan(name);

  // Remove target integrations across all linked projects first. A failure in
  // one project must not orphan the remaining projects' cleanup — collect
  // errors and keep going, then surface them together.
  const errors: Error[] = [];
  const cleanedProjects = new Set<string>();
  for (const item of plan.projects) {
    if (item.targets.length === 0) continue;
    const linkedAgents = await vaultGraph.getAgentsForProject(item.projectDir);
    const remainingAgents = linkedAgents.filter((a) => a !== name);
    const activeAgent = await vaultGraph.getActiveAgentForProject(item.projectDir);
    const fallbackAgent =
      remainingAgents.length > 0
        ? activeAgent && remainingAgents.includes(activeAgent)
          ? activeAgent
          : remainingAgents[0]
        : undefined;

    try {
      await targetAdapterEngine.removeTargets(name, item.projectDir, item.targets);
      if (fallbackAgent) {
        try {
          await targetAdapterEngine.applyTargets(fallbackAgent, item.projectDir, item.targets, {
            rosterAgents: remainingAgents,
            activeAgent: fallbackAgent,
            force: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(`Failed to re-link fallback agent "${fallbackAgent}" for project "${item.projectDir}": ${msg}`);
        }
      }
      cleanedProjects.add(item.projectDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(new Error(`Failed to clean up target integrations for project "${item.projectDir}": ${msg}`));
    }
  }

  // Update graph state last. Fail closed: a project whose target cleanup
  // failed keeps its link so a retry (unlink/delete) can find the files.
  for (const item of plan.projects) {
    if (!cleanedProjects.has(item.projectDir)) continue;
    try {
      await vaultGraph.removeProjectLink(name, item.projectDir);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(new Error(`Failed to remove project link for "${item.projectDir}": ${msg}`));
    }
  }

  if (errors.length > 0) {
    throw new Error(`Cleanup completed with ${errors.length} issue(s): ${errors.map((e) => e.message).join("; ")}`);
  }
}

export async function deleteAgent(name: string): Promise<boolean> {
  const validated = validateAgentName(name);
  const agentDir = getAgentDir(validated);
  const registry = await readRegistry();
  const hadRegistry = Boolean(registry.agents[validated]);
  const hadDir = fs.existsSync(agentDir);

  if (!hadDir && !hadRegistry) {
    return false;
  }

  await cleanupAgentIntegrations(validated);

  // Drain any in-flight mirror appends before deleting the directory so a
  // late episodes.jsonl write cannot recreate files under the deleted path.
  await drainJsonlQueue(validated);

  // Delete vault directory & registry entry last
  if (hadDir) {
    await fs.rm(agentDir, { recursive: true, force: true });
  }
  if (hadRegistry) {
    await vaultGraph.unregisterAgent(validated, registry.agents[validated]);
  }
  return true;
}

export function getAgentPath(name: string): string {
  return getAgentDir(name);
}

export function normalizeAgentName(rawName: string): string {
  if (!rawName || typeof rawName !== "string") {
    return "";
  }
  const clean = rawName.startsWith("@") ? rawName.slice(1) : rawName;
  return clean.toLowerCase().replace(SANITIZE_PATTERN, "");
}

const RESERVED_NAMES = new Set(["__proto__", "constructor", "prototype", "hasOwnProperty", "toString", "valueOf"]);

export function validateAgentName(rawName: string): string {
  if (!rawName || typeof rawName !== "string") {
    throw new Error("Invalid agent name: name cannot be empty.");
  }
  if (rawName.includes("/") || rawName.includes("\\") || rawName.includes("..")) {
    throw new Error(`Invalid agent name "${rawName}": path traversal characters are not allowed.`);
  }
  const normalized = normalizeAgentName(rawName);
  // Aligned with the storage guard (`isSafeAgentName`): every name that
  // passes creation must also pass `getAgentDir`, so creation can never mint
  // a name that later crashes a vault path join.
  if (!isSafeAgentName(normalized)) {
    throw new Error(
      `Invalid agent name "${rawName}": must start with a lowercase letter or digit, followed by [a-z0-9_-] (no path separators).`,
    );
  }
  if (RESERVED_NAMES.has(normalized)) {
    throw new Error(`Invalid agent name "${rawName}": "${normalized}" is a reserved name.`);
  }
  return normalized;
}

export function agentExists(name: string): boolean {
  // Boolean existence checks never throw (read-path split contract): an
  // invalid or poisoned name is simply missing, so listing, sync, and repair
  // skip it instead of aborting. Write paths (getAgentDir/getAgentDeletePlan)
  // throw on invalid names; callers needing validation must call
  // validateAgentName first. Normalize here so raw input ("ABC", "@abc")
  // converges on the validated identity.
  const normalized = normalizeAgentName(name);
  if (!isSafeAgentName(normalized)) {
    return false;
  }
  return fs.existsSync(getAgentDir(normalized));
}
