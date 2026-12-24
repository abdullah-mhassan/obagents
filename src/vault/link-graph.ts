import { getAgentMeta, initializeAgentMeta, updateAgentMeta as updateAgentMetaStore, type AgentMeta } from "./metadata.js";
import { projectVault, normalizeProjectPath, type ProjectConfig } from "./project.js";
import { updateRegistry, type AgentRegistryEntry } from "./registry.js";
import { type SupportedTarget } from "../utils/constants.js";
import { clearLinkIntent, isLinkGraphLockHeld, withLinkGraphLock, writeLinkIntent } from "./link-journal.js";
import { repairLinkGraphLocked } from "./doctor.js";
import { getAgentMetaPath, isSafeAgentName } from "../utils/paths.js";
import { CorruptStoreError } from "../utils/errors.js";
import { fs } from "../utils/fs.js";

export type LinkStateAction = "link" | "unlink";

export interface UpdateLinkStateOptions {
  replace?: boolean;
  keepProject?: boolean;
  /** The agent that re-applied targets will serve as the new active agent (unlink fallback). */
  activeAgent?: string;
  /**
   * Opt-in roster guard (MCP `link_agent` only): when set, extending a
   * non-empty roster requires `extendRoster: true`. Enforced inside the
   * operation lock, so concurrent bootstraps cannot both slip through a
   * check-then-act window. CLI `link` never sets this — explicit operator
   * links may always extend the roster.
   */
  guardRoster?: { extendRoster?: boolean; wasMember?: boolean };
}

/**
 * A failed operation left the Link Graph stores disagreeing AND a rollback
 * refused to overwrite a store that changed concurrently. The vault is left
 * as-is (with the interrupted-operation intent kept) so one
 * `obagents doctor --fix` run can reconcile it.
 */
export class LinkGraphConflictError extends Error {
  readonly conflicts: string[];
  constructor(conflicts: string[], causeMessage: string) {
    super(
      `${causeMessage} Refusing to roll back concurrently changed ` +
        `${conflicts.length === 1 ? "store" : "stores"} (${conflicts.join("; ")}). ` +
        `Run "obagents doctor --fix" to reconcile the Link Graph.`,
    );
    this.name = "LinkGraphConflictError";
    this.conflicts = conflicts;
  }
}

/** Key-order-insensitive comparison so equivalent stores compare equal. */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The agent ↔ project ↔ target link graph, in one module.
 *
 * A link edge is stored on the agent side (`AgentMeta.links`) and on the
 * project side (`ProjectConfig.linkedAgents` / `activeAgent`), as well as
 * tracked in the global registry (`AgentsRegistry`). This module owns all
 * 3 metadata stores so the invariant lives in a single place.
 */
export class LinkGraph {
  private updateAgentMeta(
    name: string,
    patch: (meta: AgentMeta) => AgentMeta | Promise<AgentMeta>
  ): Promise<AgentMeta> {
    return updateAgentMetaStore(name, patch);
  }

  private async updateProjectConfig(
    projectDir: string,
    patch: (config: ProjectConfig) => ProjectConfig | Promise<ProjectConfig>
  ): Promise<ProjectConfig> {
    return projectVault.updateProjectConfig(projectDir, patch);
  }

  /**
   * Updates Registry (`agents.json`), Agent Metadata (`agent.json`), and
   * Project Config (`.obagents-project.json`) as one operation.
   *
   * The whole operation runs under a single operation-level lock (one lock
   * domain for all three stores, so two processes cannot interleave store
   * writes), with an intent record written before the first store and cleared
   * after the last. A crash between stores leaves the intent behind; the next
   * operation rolls it forward before recording its own.
   *
   * Rollback never overwrites a store that changed concurrently: it restores
   * a store only when the store still holds exactly what this operation
   * wrote, and otherwise surfaces a `LinkGraphConflictError` that keeps the
   * intent, so `obagents doctor --fix` can reconcile the disagreement.
   */
  async updateLinkState(
    agentName: string,
    projectDir: string,
    targets: SupportedTarget[] | string[],
    action: LinkStateAction,
    options: UpdateLinkStateOptions = {},
  ): Promise<void> {
    await withLinkGraphLock(() =>
      this.updateLinkStateLocked(agentName, projectDir, targets, action, options),
    );
  }

  /**
   * Lock-free core of {@link updateLinkState}. The caller MUST hold
   * `withLinkGraphLock` (e.g. a `linkAgent`/`unlinkAgent` that already holds
   * the operation lock across its file writes) — enforced at runtime: calls
   * outside the lock throw instead of reopening the metadata race. Crashes
   * mid-operation still leave the intent record behind for `doctor --fix`,
   * exactly as the locking wrapper.
   */
  async updateLinkStateLocked(
    agentName: string,
    projectDir: string,
    targets: SupportedTarget[] | string[],
    action: LinkStateAction,
    options: UpdateLinkStateOptions = {},
  ): Promise<void> {
    if (!isLinkGraphLockHeld()) {
      throw new Error(
        "updateLinkStateLocked must be called under withLinkGraphLock. " +
          "Use updateLinkState (locking) or hold the operation lock across file writes first.",
      );
    }
    // Canonical Project identity, re-resolved inside the lock: a subdirectory
    // spelling converges on the ancestor root, so pre-check messaging,
    // enforcement, and every store agree even if the project root appeared
    // between the pre-check and lock acquisition.
    // Keep reads symmetric: getTargetsForAgent/getAgentsForProject must also
    // use resolveCanonicalProjectDir, otherwise subdir spellings miss root edges.
    const normProject = projectVault.resolveCanonicalProjectDir(projectDir);
    const validTargets = targets as SupportedTarget[];

    // Roll forward whatever a crashed predecessor left behind first, before
    // validating this operation: a validation failure must not wedge the
    // journal for the next operation.
    await repairLinkGraphLocked();

    // In-lock Agent existence re-validation: a concurrent delete between the
    // caller's pre-check and lock acquisition must fail here instead of
    // resurrecting empty metadata (updateAgentMeta would otherwise mint a
    // fresh default when agent.json is missing) with fresh working memory.
    // The metadata file (not the directory) is the liveness signal: a
    // present-but-empty dir from a crashed create or partial delete still
    // counts as gone.
    if (!isSafeAgentName(agentName) || !fs.existsSync(getAgentMetaPath(agentName))) {
      throw new Error(`Agent "${agentName}" does not exist. Run: obagents create ${agentName}`);
    }

    {
      // Snapshot pre-operation Roster membership for crash replay: an
      // idempotent relink of an existing member must roll forward even when
      // others are present, while a true extension without consent rolls back.
      let wasMember = false;
      try {
        wasMember = (await projectVault.getProjectConfig(normProject)).linkedAgents.includes(agentName);
      } catch (err) {
        if (!(err instanceof CorruptStoreError)) throw err;
        wasMember = false;
      }

      await writeLinkIntent({
        agentName,
        projectDir: normProject,
        targets: [...validTargets],
        action,
        options: {
          replace: options.replace,
          keepProject: options.keepProject,
          activeAgent: options.activeAgent,
          guardRoster: options.guardRoster ? { ...options.guardRoster, wasMember } : undefined,
        },
      });

      // Each rollback restores its store only when untouched since this
      // operation wrote it, and reports a conflict description otherwise.
      const rollbacks: Array<() => Promise<string | null>> = [];

      try {
        if (action === "link") {
          // 1. Update ProjectConfig safely under lock
          let prevProjectConfig: ProjectConfig | undefined;
          const nextProjectConfig = await this.updateProjectConfig(normProject, (config) => {
            prevProjectConfig = config;
            if (
              options.guardRoster !== undefined &&
              config.linkedAgents.length > 0 &&
              !config.linkedAgents.includes(agentName) &&
              options.guardRoster.extendRoster !== true
            ) {
              throw new Error(
                `Agent "${agentName}" is not linked to project "${normProject}". Linked agents: ${config.linkedAgents.join(", ")}. Pass extendRoster: true to extend the roster.`,
              );
            }
            const linkedAgents = [...new Set([...config.linkedAgents, agentName])];
            const activeAgent = config.activeAgent ?? agentName;
            return { ...config, linkedAgents, activeAgent };
          });
          rollbacks.push(async () => {
            if (prevProjectConfig === undefined) return null;
            const restoredConfig = prevProjectConfig;
            let current: ProjectConfig;
            try {
              current = await projectVault.getProjectConfig(normProject);
            } catch {
              return `Project Config for "${normProject}" cannot be verified, so its pre-operation snapshot was not restored`;
            }
            if (stableStringify(current) !== stableStringify(nextProjectConfig)) {
              return `Project Config for "${normProject}" changed while the failed operation was rolling back`;
            }
            await projectVault.writeProjectConfig(normProject, restoredConfig);
            return null;
          });

          // 2. Update AgentMeta safely under lock
          let prevAgentMeta: AgentMeta | undefined;
          const nextAgentMeta = await this.updateAgentMeta(agentName, (meta) => {
            prevAgentMeta = meta;
            const currentMeta: AgentMeta = {
              ...meta,
              links: meta.links.map((l) => ({
                projectDir: l.projectDir,
                targets: [...l.targets],
              })),
            };
            const existingLink = currentMeta.links.find(
              (l) => l.projectDir === normProject,
            );
            if (existingLink) {
              existingLink.targets = options.replace
                ? ([...new Set(validTargets)] as SupportedTarget[])
                : ([...new Set([...existingLink.targets, ...validTargets])] as SupportedTarget[]);
            } else {
              currentMeta.links.push({
                projectDir: normProject,
                targets: [...new Set(validTargets)] as SupportedTarget[],
              });
            }
            return currentMeta;
          });
          rollbacks.push(async () => {
            if (prevAgentMeta === undefined) return null;
            const restoredMeta = prevAgentMeta;
            let current: AgentMeta | null;
            try {
              current = await getAgentMeta(agentName);
            } catch {
              return `Agent Metadata for "${agentName}" cannot be verified, so its pre-operation snapshot was not restored`;
            }
            if (stableStringify(current) !== stableStringify(nextAgentMeta)) {
              return `Agent Metadata for "${agentName}" changed while the failed operation was rolling back`;
            }
            await this.updateAgentMeta(agentName, () => restoredMeta);
            return null;
          });

          // 3. Update Registry safely under lock
          await updateRegistry((registry) => {
            const existingEntry = registry.agents[agentName];
            const createdAt =
              existingEntry?.createdAt ??
              nextAgentMeta.createdAt ??
              new Date().toISOString();
            const allTargets = [
              ...new Set(nextAgentMeta.links.flatMap((l) => l.targets)),
            ];
            return {
              ...registry,
              agents: {
                ...registry.agents,
                [agentName]: { createdAt, targets: allTargets },
              },
            };
          });
        } else {
          // action === "unlink"
          // 1. Update AgentMeta safely under lock
          let prevAgentMeta: AgentMeta | undefined;
          let remainingTargetsForProject: SupportedTarget[] = [];
          const nextAgentMeta = await this.updateAgentMeta(agentName, (meta) => {
            prevAgentMeta = meta;
            const currentMeta: AgentMeta = {
              ...meta,
              links: meta.links.map((l) => ({
                projectDir: l.projectDir,
                targets: [...l.targets],
              })),
            };
            const existingLinkIndex = currentMeta.links.findIndex(
              (l) => l.projectDir === normProject,
            );
            if (existingLinkIndex >= 0) {
              const existingLink = currentMeta.links[existingLinkIndex];
              if (existingLink) {
                if (validTargets.length === 0) {
                  currentMeta.links.splice(existingLinkIndex, 1);
                } else {
                  const remaining = existingLink.targets.filter(
                    (t) => !validTargets.includes(t),
                  );
                  if (remaining.length === 0) {
                    currentMeta.links.splice(existingLinkIndex, 1);
                  } else {
                    existingLink.targets = remaining;
                    remainingTargetsForProject = remaining;
                  }
                }
              }
            }
            return currentMeta;
          });
          rollbacks.push(async () => {
            if (prevAgentMeta === undefined) return null;
            const restoredMeta = prevAgentMeta;
            let current: AgentMeta | null;
            try {
              current = await getAgentMeta(agentName);
            } catch {
              return `Agent Metadata for "${agentName}" cannot be verified, so its pre-operation snapshot was not restored`;
            }
            if (stableStringify(current) !== stableStringify(nextAgentMeta)) {
              return `Agent Metadata for "${agentName}" changed while the failed operation was rolling back`;
            }
            await this.updateAgentMeta(agentName, () => restoredMeta);
            return null;
          });

          // 2. Update ProjectConfig safely under lock if no targets remain
          if (!options.keepProject && remainingTargetsForProject.length === 0) {
            let prevProjectConfig: ProjectConfig | undefined;
            const nextProjectConfig = await this.updateProjectConfig(normProject, (config) => {
              prevProjectConfig = config;
              const linkedAgents = config.linkedAgents.filter(
                (a) => a !== agentName,
              );
              // When a fallback agent re-applied the targets, it becomes the
              // active runtime agent instead of leaving the project orphaned.
              const activeAgent =
                config.activeAgent === agentName
                  ? options.activeAgent ?? undefined
                  : config.activeAgent;
              return { ...config, linkedAgents, activeAgent };
            });
            rollbacks.push(async () => {
              if (prevProjectConfig === undefined) return null;
              const restoredConfig = prevProjectConfig;
              let current: ProjectConfig;
              try {
                current = await projectVault.getProjectConfig(normProject);
              } catch {
                return `Project Config for "${normProject}" cannot be verified, so its pre-operation snapshot was not restored`;
              }
              if (stableStringify(current) !== stableStringify(nextProjectConfig)) {
                return `Project Config for "${normProject}" changed while the failed operation was rolling back`;
              }
              await projectVault.writeProjectConfig(normProject, restoredConfig);
              return null;
            });
          }

          // 3. Update Registry safely under lock
          await updateRegistry((registry) => {
            const existingEntry = registry.agents[agentName];
            if (existingEntry) {
              const allTargets = [
                ...new Set(nextAgentMeta.links.flatMap((l) => l.targets)),
              ];
              return {
                ...registry,
                agents: {
                  ...registry.agents,
                  [agentName]: { ...existingEntry, targets: allTargets },
                },
              };
            }
            return registry;
          });
        }
      } catch (err) {
        const conflicts: string[] = [];
        for (const rb of rollbacks.reverse()) {
          try {
            const conflict = await rb();
            if (conflict) conflicts.push(conflict);
          } catch (rollbackErr) {
            const reason = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
            conflicts.push(`a rollback write failed (${reason})`);
          }
        }
        if (conflicts.length > 0) {
          // Residue remains: keep the intent so `obagents doctor --fix`
          // can roll the interrupted operation forward.
          throw new LinkGraphConflictError(
            conflicts,
            err instanceof Error ? err.message : String(err),
          );
        }
        await clearLinkIntent();
        throw err;
      }

      await clearLinkIntent();
    }
  }

  async link(
    agent: string,
    targets: SupportedTarget[] | string[],
    projectDir: string,
    options: { replace?: boolean } = {},
  ): Promise<void> {
    await this.updateLinkState(agent, projectDir, targets, "link", options);
  }

  /**
   * Creates the Registry + AgentMeta pair for a new agent. The LinkGraph owns
   * every write to the metadata stores, so `createAgent` routes through here.
   * Runs under the operation-level lock so a concurrent `updateLinkState`
   * cannot interleave between the two writes.
   */
  async registerAgent(name: string, meta: AgentMeta): Promise<void> {
    await withLinkGraphLock(async () => {
      await initializeAgentMeta(name, meta);
      await updateRegistry((registry) => {
        registry.agents[name] = { createdAt: meta.createdAt, targets: [] };
        return registry;
      });
    });
  }

  /**
   * Removes the Registry entry + AgentMeta for a deleted agent.
   */
  async unregisterAgent(name: string, entry: AgentRegistryEntry | undefined): Promise<void> {
    await withLinkGraphLock(async () => {
      if (entry) {
        await updateRegistry((registry) => {
          delete registry.agents[name];
          return registry;
        });
      }
    });
  }

  async unlink(
    agent: string,
    targets: SupportedTarget[] | string[],
    projectDir: string,
    options: { keepProject?: boolean } = {},
  ): Promise<void> {
    await this.updateLinkState(agent, projectDir, targets, "unlink", options);
  }

  async getProjectsForAgent(agent: string): Promise<string[]> {
    const meta = await getAgentMeta(agent);
    return meta?.links.map((l) => l.projectDir) ?? [];
  }

  async getAgentsForProject(projectDir: string): Promise<string[]> {
    const normProject = normalizeProjectPath(projectDir);
    return (await projectVault.getProjectConfig(normProject)).linkedAgents;
  }

  async getTargetsForAgent(agent: string, projectDir: string): Promise<SupportedTarget[]> {
    const normProject = normalizeProjectPath(projectDir);
    const meta = await getAgentMeta(agent);
    const link = meta?.links.find((l) => l.projectDir === normProject);
    return link?.targets ?? [];
  }

  async getActiveAgentForProject(
    projectDir: string,
  ): Promise<string | undefined> {
    const normProject = normalizeProjectPath(projectDir);
    return (await projectVault.getProjectConfig(normProject)).activeAgent;
  }

  async setActiveAgentForProject(
    projectDir: string,
    agent: string | undefined,
  ): Promise<void> {
    // Pass through: setActiveAgentLocked re-resolves via
    // resolveCanonicalProjectDir (ancestor-root lookup), so an outer
    // normalize here would be redundant double canonicalization.
    await withLinkGraphLock(async () => {
      await this.setActiveAgentLocked(projectDir, agent);
    });
  }

  /**
   * Lock-free core of {@link setActiveAgentForProject} for callers that
   * already hold the operation lock (e.g. `activateAgent` holding the
   * whole-operation lock across Target writes). Asserts lock ownership like
   * {@link updateLinkStateLocked}. Re-validates membership inside the lock so
   * a concurrent unlink cannot leave files flipped with stale metadata.
   */
  async setActiveAgentLocked(
    projectDir: string,
    agent: string | undefined,
  ): Promise<void> {
    if (!isLinkGraphLockHeld()) {
      throw new Error(
        "setActiveAgentLocked must be called under withLinkGraphLock. " +
          "Use setActiveAgentForProject (locking) instead.",
      );
    }
    const normProject = projectVault.resolveCanonicalProjectDir(projectDir);
    if (agent !== undefined) {
      // Membership first (pinned contract: unknown names report "not
      // linked"), then vault liveness for dangling roster entries from a
      // concurrent delete. The write below re-checks membership atomically
      // inside the patch callback so a linkedAgents change between this
      // read and the write cannot slip through.
      const pre = await projectVault.getProjectConfig(normProject);
      if (!pre.linkedAgents.includes(agent)) {
        throw new Error(`Cannot set active agent to "${agent}" because it is not linked to project "${normProject}".`);
      }
      if (!isSafeAgentName(agent) || !fs.existsSync(getAgentMetaPath(agent))) {
        throw new Error(`Agent "${agent}" does not exist. Run: obagents create ${agent}`);
      }
    }
    await this.updateProjectConfig(normProject, (config) => {
      if (agent !== undefined && !config.linkedAgents.includes(agent)) {
        throw new Error(`Cannot set active agent to "${agent}" because it is not linked to project "${normProject}".`);
      }
      return { ...config, activeAgent: agent };
    });
  }

  async removeProjectLink(agent: string, projectDir: string): Promise<void> {
    await this.unlink(agent, [], projectDir, { keepProject: false });
  }
}

export const linkGraph = new LinkGraph();
export const vaultGraph = linkGraph;
export const VaultGraph = LinkGraph;


