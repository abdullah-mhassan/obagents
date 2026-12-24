import type { AdapterResult } from "../linker/types.js";
import { targetAdapterEngine, TargetAdapterEngine } from "../linker/engine.js";
import { DESCRIPTORS } from "../linker/mappers/declarations.js";
import { agentExists } from "./agent.js";
import { vaultGraph, LinkGraph } from "./link-graph.js";
import { projectVault } from "./project.js";
import { withLinkGraphLock } from "./link-journal.js";
import { SUPPORTED_TARGETS, CORE_TARGETS, type SupportedTarget, type CoreTarget } from "../utils/constants.js";
import { fs } from "../utils/fs.js";
import { logger } from "../utils/logger.js";

export interface LinkOptions {
  targets?: string[];
  dryRun?: boolean;
  force?: boolean;
  replace?: boolean;
  projectDir?: string;
  /**
   * Enforce the roster guard inside the link-graph lock (MCP `link_agent`):
   * extending a non-empty roster requires `extendRoster: true`. When
   * `guardRoster` is false/omitted (CLI links), any roster may be extended.
   */
  guardRoster?: boolean;
  extendRoster?: boolean;
}

export interface UnlinkOptions {
  targets?: string[];
  dryRun?: boolean;
  projectDir?: string;
}

export interface LinkOutcome {
  agent: string;
  projectDir: string;
  results: Array<{ target: string; key: string; result: AdapterResult }>;
  warnings: string[];
}

export interface UnlinkOutcome {
  agent: string;
  projectDir: string;
  results: Array<{ target: string; key: string; cleaned: boolean }>;
}

export interface SyncProjectOutcome {
  projectDir: string;
  results: Array<{ target: string; result: AdapterResult }>;
  warnings: string[];
}

export type SyncReport =
  | { status: "not-found"; agent: string }
  | { status: "not-linked"; agent: string }
  | { status: "no-targets"; agent: string }
  | { status: "success"; agent: string; syncedCount: number; projects: SyncProjectOutcome[] }
  | { status: "error"; agent: string; errors: string[]; projects: SyncProjectOutcome[] };

function validateTarget(target: string): SupportedTarget {
  if (!SUPPORTED_TARGETS.includes(target as SupportedTarget)) {
    throw new Error(
      `Unsupported target "${target}". Supported: ${SUPPORTED_TARGETS.join(", ")}.`,
    );
  }
  return target as SupportedTarget;
}

function resolveTargets(explicitTargets?: string[]): string[] {
  if (explicitTargets && explicitTargets.length > 0) {
    return explicitTargets.map(validateTarget);
  }
  throw new Error(
    `No target specified. Specify --target <tool>. Supported: ${SUPPORTED_TARGETS.join(", ")}.`,
  );
}

function resolveLinkingTargets(explicitTargets?: string[]): string[] {
  if (explicitTargets && explicitTargets.length > 0) {
    return explicitTargets.map((t) => {
      validateTarget(t);
      if (!CORE_TARGETS.includes(t as CoreTarget)) {
        throw new Error(
          `Unsupported target "${t}". The verified core targets are: ${CORE_TARGETS.join(", ")}. ` +
            `This target is unlink-only (legacy).`,
        );
      }
      return t;
    });
  }
  throw new Error(
    `No target specified. Specify --target <tool>. Supported: ${CORE_TARGETS.join(", ")}.`,
  );
}

/**
 * Non-file Target effects (ticket 02): every adapter writes its project
 * file (covered by byte snapshots), but several also touch state no byte
 * snapshot can restore — MCP registrations in global/per-project configs
 * and external hooks (Claude settings, Codex CLI). These are tracked
 * explicitly so rollback never silently skips them: file content is
 * restored byte-identically while non-file effects are cleaned/re-applied
 * best-effort via remove, with a warning pointing at `obagents diff`.
 */
function nonFileEffectKinds(key: string): string[] {
  const descriptor = DESCRIPTORS.find((d) => d.key === key);
  if (!descriptor) return [];
  const kinds: string[] = [];
  if ("mcp" in descriptor && descriptor.mcp) kinds.push("MCP registration");
  if ("afterWrite" in descriptor && typeof descriptor.afterWrite === "function") {
    kinds.push("external registration");
  }
  if ("afterClean" in descriptor && typeof descriptor.afterClean === "function") {
    if (!kinds.includes("external registration")) kinds.push("external registration");
  }
  return kinds;
}

function nonFileEffectWarning(keys: string[]): string | null {
  const flagged = keys.filter((k) => nonFileEffectKinds(k).length > 0);
  if (flagged.length === 0) return null;
  const parts = flagged.map((k) => `"${k}" (${nonFileEffectKinds(k).join(", ")})`);
  return (
    `Target(s) ${parts.join(", ")} carry non-file side effects beyond the project file. ` +
    `Rollback restores project files byte-identically and cleans/re-applies those registrations best-effort; ` +
    `run "obagents diff" to verify the current state.`
  );
}

export class RollbackFailedError extends Error {
  readonly originalError: Error;
  readonly orphanedTargets: string[];
  readonly projectDir: string;
  readonly operation: "link" | "unlink";
  constructor(
    originalError: Error,
    orphanedTargets: string[],
    projectDir: string,
    operation: "link" | "unlink" = "link",
  ) {
    const origMsg = originalError.message;
    const targetList = orphanedTargets.join(", ");
    const targetArg = orphanedTargets.join(",");
    const message =
      operation === "link"
        ? `Link failed and automatic rollback also failed. Targets [${targetList}] ` +
          `may have leftover config in ${projectDir}. Run "obagents unlink --target ${targetArg}" ` +
          `to clean up manually, then retry. Original error: ${origMsg}`
        : `Unlink failed and automatic recovery also failed. Targets [${targetList}] ` +
          `may be left in an inconsistent state in ${projectDir} (partially removed or reapplied). ` +
          `Run "obagents diff" to inspect the current state, then "obagents link --target ${targetArg} --force" ` +
          `to restore, or "obagents unlink --target ${targetArg}" to finish cleaning up. Original error: ${origMsg}`;
    super(message);
    this.name = "RollbackFailedError";
    this.originalError = originalError;
    this.orphanedTargets = orphanedTargets;
    this.projectDir = projectDir;
    this.operation = operation;
  }
}

export class VaultSyncEngine {
  private targetEngine: TargetAdapterEngine;
  private graph: LinkGraph;
  constructor(
    targetEngine: TargetAdapterEngine = targetAdapterEngine,
    graph: LinkGraph = vaultGraph,
  ) {
    this.targetEngine = targetEngine;
    this.graph = graph;
  }

  /**
   * One canonical directory per project: the discovered ancestor root when
   * the caller sits inside a linked project, otherwise the resolved
   * directory itself. Both the project-side (Project Config) and agent-side
   * (Agent Metadata) stores key on it, so a link from a subdirectory is
   * reachable from the root.
   */
  private canonicalProjectDir(input?: string): string {
    return projectVault.resolveCanonicalProjectDir(input ?? process.cwd());
  }

  async linkAgent(name: string, options: LinkOptions): Promise<LinkOutcome> {
    if (!agentExists(name)) {
      throw new Error(`Agent "${name}" does not exist. Run: obagents create ${name}`);
    }

    const projectDir = this.canonicalProjectDir(options.projectDir);
    const targets = resolveLinkingTargets(options.targets);

    // Whole-operation lock: target file writes (markdown blocks, MCP configs,
    // external CLI registrations) and the link-graph commit run under one
    // operation-level lock, so concurrent links cannot interleave
    // read-modify-write cycles into lost blocks or file/graph divergence.
    // The graph commit uses the lock-free variant — the locking wrapper would
    // deadlock on the already-held lock. Dry-run skips the lock:
    // previews stay contention-free and side-effect-free but may tear under
    // concurrent mutation (see TORN_READ_NOTE — the one documented tradeoff).
    const run = async (): Promise<LinkOutcome> => {
    const warnings: string[] = [];

    // In-lock re-validation (non-dry-run runs hold the operation lock):
    // a concurrent delete between the pre-check above and lock acquisition
    // must fail here — never proceed to write files for a missing agent.
    // The canonical identity is re-resolved too, so a project root created
    // in the gap cannot fork a duplicate scope.
    // Empty-string projectDir falls back to the pre-resolved projectDir
    // (consistent with resolveHiveProjectDir trim semantics): canonicalizePath
    // throws on empty, so never pass a blank string to the resolver.
    const rawDir = options.projectDir?.trim() ? options.projectDir : projectDir;
    const effectiveDir = !options.dryRun
      ? projectVault.resolveCanonicalProjectDir(rawDir)
      : projectDir;
    if (!options.dryRun && !agentExists(name)) {
      throw new Error(`Agent "${name}" does not exist. Run: obagents create ${name}`);
    }

    const rosterAgents = await this.getAgentsForProject(effectiveDir);
    const activeAgent = await this.getActiveAgentForProject(effectiveDir);

    if (!options.dryRun) {
      await projectVault.ensureProjectMemoryExists(name, effectiveDir);
    }

    const appliedTargets: string[] = [];
    const results: Array<{ target: string; key: string; result: AdapterResult }> = [];
    // Snapshot the Target set that existed before this command: a later
    // failure must roll back only Targets that are new in this run. Removing
    // a pre-existing Target would delete wiring the graph still claims.
    const preExistingTargets = new Set<string>(await this.getTargetsForAgent(name, effectiveDir));
    // Capture pre-command bytes for the pre-existing Targets this run may
    // rewrite, so rollback can restore them byte-identically. Re-applying
    // would stamp a fresh `generated` marker and is never byte-identical.
    // Adapters without a project file path expose non-file effects only
    // (MCP registrations, external hooks): tracked via nonFileEffectWarning
    // below, recovered via remove — never silently skipped.
    const byteSnapshots = new Map<string, { path: string; exists: boolean; bytes?: string }>();
    if (!options.dryRun) {
      for (const key of targets) {
        if (!preExistingTargets.has(key) || byteSnapshots.has(key)) {
          continue;
        }
        const filePath = this.targetEngine.getAdapter(key)?.filePath?.(effectiveDir);
        if (!filePath) {
          continue;
        }
        if (!fs.existsSync(filePath)) {
          byteSnapshots.set(key, { path: filePath, exists: false });
          continue;
        }
        try {
          byteSnapshots.set(key, { path: filePath, exists: true, bytes: await fs.readFile(filePath, "utf8") });
        } catch {
          // Unreadable pre-command file: no snapshot; rollback falls back to
          // re-applying this Target instead of restoring bytes.
          byteSnapshots.set(key, { path: filePath, exists: true });
        }
      }
    }
    try {
      for (const key of targets) {
        const res = await this.targetEngine.applyTarget(name, effectiveDir, key, {
          rosterAgents,
          activeAgent,
          dryRun: options.dryRun,
          force: options.force,
        });
        results.push(res);
        appliedTargets.push(key);
      }

      if (!options.dryRun) {
        // Inside the same rollback scope as the target writes: if the metadata
        // commit throws, the target files must be rolled back too. Lock-free
        // variant: this method already holds the operation lock (see above) —
        // the locking wrapper would deadlock on re-acquisition.
        await this.graph.updateLinkStateLocked(name, effectiveDir, targets, "link", {
          replace: options.replace,
          guardRoster: options.guardRoster === true ? { extendRoster: options.extendRoster } : undefined,
        });
      }
      const nonFileWarning = nonFileEffectWarning(targets);
      if (nonFileWarning) warnings.push(`Note: ${nonFileWarning}`);
    } catch (err) {
      if (!options.dryRun) {
        // The failure may have hit a target that wrote content and THEN
        // failed (e.g. block injected, MCP registration threw). Include that
        // in-flight key in the rollback so no partial content stays behind.
        const toRollback = [...appliedTargets];
        // The loop fails at iteration appliedTargets.length: that key is the
        // in-flight one (it may have written content before throwing).
        const currentKey = targets[appliedTargets.length];
        if (currentKey !== undefined && !toRollback.includes(currentKey)) {
          toRollback.push(currentKey);
        }
        // Only Targets that are new in this run are removed. Pre-existing
        // ones are restored to their pre-command bytes instead, so the graph
        // (which still claims them) and the filesystem keep agreeing.
        // Non-file effects (MCP registrations, external hooks) have no byte
        // snapshot: removeTargets cleans them best-effort below, and the
        // warning surfaces that they are not byte-restored.
        const removeSet = toRollback.filter((t) => !preExistingTargets.has(t));
        const restoreSet = toRollback.filter((t) => preExistingTargets.has(t));
        const originalError = err instanceof Error ? err : new Error(String(err));
        const rollbackFailures: string[] = [];
        if (removeSet.length > 0) {
          try {
            await this.targetEngine.removeTargets(name, effectiveDir, removeSet, { dryRun: false });
          } catch {
            rollbackFailures.push(...removeSet);
          }
        }
        for (const key of restoreSet) {
          try {
            await this.restorePreExistingTarget(name, effectiveDir, key, byteSnapshots, rosterAgents, activeAgent);
          } catch {
            rollbackFailures.push(key);
          }
        }
        if (rollbackFailures.length > 0) {
          throw new RollbackFailedError(originalError, rollbackFailures, effectiveDir);
        }
        if (restoreSet.length > 0) {
          // The command failed but pre-existing wiring survived: report that
          // explicitly instead of surfacing only the primary error.
          const removed = removeSet.length > 0 ? ` Removed new Targets [${removeSet.join(", ")}].` : "";
          logger.warning(
            `Link for agent "${name}" in ${effectiveDir} failed (${originalError.message}). ` +
              `Pre-existing Targets [${restoreSet.join(", ")}] were restored to their previous content.${removed} ` +
              `Run "obagents diff" to verify the current state before retrying.`,
          );
        }
        const nonFileWarning = nonFileEffectWarning(toRollback);
        if (nonFileWarning) {
          logger.warning(`${nonFileWarning} (during rollback of failed link for "${name}").`);
        }
      }
      throw err;
    }

    return { agent: name, projectDir: effectiveDir, results, warnings };
    };
    if (options.dryRun) {
      return run();
    }
    return withLinkGraphLock(run);
  }

  /**
   * Restores one pre-existing Target to its pre-command state after a failed
   * link: exact bytes when a snapshot exists (byte-identical, including the
   * `generated` marker), restored absence when the file did not exist before
   * the run, or a best-effort re-apply when the adapter exposes no file path.
   */
  private async restorePreExistingTarget(
    name: string,
    projectDir: string,
    key: string,
    byteSnapshots: Map<string, { path: string; exists: boolean; bytes?: string }>,
    rosterAgents: string[],
    activeAgent: string | undefined,
  ): Promise<void> {
    const snapshot = byteSnapshots.get(key);
    if (snapshot && snapshot.exists && snapshot.bytes !== undefined) {
      await fs.writeFile(snapshot.path, snapshot.bytes, "utf8");
      return;
    }
    if (snapshot && !snapshot.exists) {
      // The file was already absent before this run (pre-existing drift):
      // restore that absence instead of leaving this run's partial write.
      await fs.rm(snapshot.path, { force: true });
      return;
    }
    // No byte snapshot (adapter exposes no file path, or the pre-command
    // read failed): re-apply the Target's current expected content so no
    // partial write survives. This heals the file but cannot promise
    // byte-identity.
    await this.targetEngine.applyTargets(name, projectDir, [key], {
      rosterAgents,
      activeAgent,
      dryRun: false,
      force: true,
    });
  }

  async unlinkAgent(name: string, options: UnlinkOptions): Promise<UnlinkOutcome> {
    if (!agentExists(name)) {
      throw new Error(`Agent "${name}" does not exist. Run: obagents create ${name}`);
    }

    const projectDir = this.canonicalProjectDir(options.projectDir);
    const targets = resolveTargets(options.targets);

    // Same whole-operation lock as the link path: removals, the fallback
    // re-application, and the graph commit serialize against concurrent
    // links/unlinks. Lock-free commit variant inside (see linkAgent).
    // Dry-run skips the lock (torn-read tradeoff documented on TORN_READ_NOTE).
    const run = async (): Promise<UnlinkOutcome> => {
    // Same empty-trim fallback as the link path: a blank projectDir never
    // reaches canonicalizePath (which throws on empty).
    const rawUnlinkDir = options.projectDir?.trim() ? options.projectDir : projectDir;
    const effectiveDir = !options.dryRun
      ? projectVault.resolveCanonicalProjectDir(rawUnlinkDir)
      : projectDir;
    if (!options.dryRun && !agentExists(name)) {
      throw new Error(`Agent "${name}" does not exist. Run: obagents create ${name}`);
    }
    const linkedAgents = await this.graph.getAgentsForProject(effectiveDir);
    const remainingAgents = linkedAgents.filter((a) => a !== name);
    const activeAgent = await this.graph.getActiveAgentForProject(effectiveDir);
    const fallbackAgent =
      remainingAgents.length > 0
        ? activeAgent && remainingAgents.includes(activeAgent)
          ? activeAgent
          : remainingAgents[0]
        : undefined;

    let results: Array<{ target: string; key: string; cleaned: boolean }> = [];
    // Snapshot pre-command bytes for every target file (like the link path),
    // so a later failure restores byte-identical content instead of
    // re-applying fresh markers — including the fallback agent's files when
    // the fallback re-application itself is what fails. Adapters without a
    // project file path expose non-file effects only: tracked via warning,
    // recovered via re-apply — never silently skipped.
    const byteSnapshots = new Map<string, { path: string; exists: boolean; bytes?: string }>();
    if (!options.dryRun) {
      const snapshotKeys = new Set<string>(targets);
      for (const key of snapshotKeys) {
        if (byteSnapshots.has(key)) continue;
        const filePath = this.targetEngine.getAdapter(key)?.filePath?.(effectiveDir);
        if (!filePath) continue;
        if (!fs.existsSync(filePath)) {
          byteSnapshots.set(key, { path: filePath, exists: false });
          continue;
        }
        try {
          byteSnapshots.set(key, { path: filePath, exists: true, bytes: await fs.readFile(filePath, "utf8") });
        } catch {
          byteSnapshots.set(key, { path: filePath, exists: true });
        }
      }
    }
    try {
      for (const key of targets) {
        let otherAgentHasTarget = false;
        for (const remAgent of remainingAgents) {
          const remTargets = await this.graph.getTargetsForAgent(remAgent, effectiveDir);
          if (remTargets.includes(key as SupportedTarget)) {
            otherAgentHasTarget = true;
            break;
          }
        }
        const removeRes = await this.targetEngine.removeTarget(name, effectiveDir, key, {
          dryRun: options.dryRun,
          otherAgentHasTarget,
        });
        results.push(removeRes);
      }

      if (fallbackAgent) {
        await this.targetEngine.applyTargets(fallbackAgent, effectiveDir, targets, {
          rosterAgents: remainingAgents,
          activeAgent: fallbackAgent,
          dryRun: options.dryRun,
          force: true,
        });
      }

      if (!options.dryRun) {
        // Same rollback scope as the target writes: a metadata failure must
        // trigger recovery. Lock-free variant — the operation lock is already
        // held (see above); the locking wrapper would deadlock.
        await this.graph.updateLinkStateLocked(name, effectiveDir, targets, "unlink", {
          activeAgent: fallbackAgent,
        });
      }
    } catch (err) {
      if (!options.dryRun) {
        // Restore byte-identical pre-command content for every touched file:
        // the unlinked agent's files AND the fallback agent's re-applied
        // files. Re-applying would stamp fresh `generated` markers instead of
        // the previous bytes; entries without a snapshot (no file path, or an
        // unreadable pre-command read) fall back to re-applying the unlinked
        // agent so no partial write survives. Non-file effects (MCP
        // registrations, external hooks) are cleaned best-effort by the
        // re-apply; run "obagents diff" to verify.
        const restoreFailures: string[] = [];
        for (const [key, snapshot] of byteSnapshots) {
          try {
            if (snapshot.exists && snapshot.bytes !== undefined) {
              await fs.writeFile(snapshot.path, snapshot.bytes, "utf8");
            } else if (!snapshot.exists) {
              await fs.rm(snapshot.path, { force: true });
            } else {
              const rosterAgents = await this.getAgentsForProject(effectiveDir);
              const currentActiveAgent = await this.getActiveAgentForProject(effectiveDir);
              await this.targetEngine.applyTargets(name, effectiveDir, [key], {
                rosterAgents,
                activeAgent: currentActiveAgent,
                dryRun: false,
                force: true,
              });
            }
          } catch {
            restoreFailures.push(key);
          }
        }
        if (restoreFailures.length > 0) {
          const originalError = err instanceof Error ? err : new Error(String(err));
          throw new RollbackFailedError(originalError, restoreFailures, effectiveDir, "unlink");
        }
        const nonFileWarning = nonFileEffectWarning(targets);
        if (nonFileWarning) {
          logger.warning(`${nonFileWarning} (during recovery of failed unlink for "${name}").`);
        }
      }
      throw err;
    }

    return { agent: name, projectDir: effectiveDir, results };
    };
    if (options.dryRun) {
      return run();
    }
    return withLinkGraphLock(run);
  }

  async syncAgentAcrossProjects(
    agentName: string,
    options?: { dryRun?: boolean },
  ): Promise<SyncReport> {
    if (!agentExists(agentName)) {
      return { status: "not-found", agent: agentName };
    }

    const projects = await this.getProjectsForAgent(agentName);
    if (projects.length === 0) {
      return { status: "not-linked", agent: agentName };
    }

    const projectOutcomes: SyncProjectOutcome[] = [];
    let syncedCount = 0;
    const syncErrors: string[] = [];

    for (const projectDir of projects) {
      const targets = await this.getTargetsForAgent(agentName, projectDir);
      if (targets.length === 0) {
        continue;
      }

      // Legacy targets are unlink-only; re-linking them throws. Skip them with
      // a warning so sync doesn't abort on older graph entries.
      const linkable = targets.filter((t) => CORE_TARGETS.includes(t as CoreTarget));
      const legacy = targets.filter((t) => !CORE_TARGETS.includes(t as CoreTarget));
      const warnings: string[] = legacy.map((t) =>
        `Target "${t}" is unlink-only (legacy); skipped during sync. Run "obagents unlink ${agentName} --target ${t}" to clean it up.`,
      );
      if (linkable.length === 0) {
        projectOutcomes.push({ projectDir, results: [], warnings });
        continue;
      }

      // Best-effort per project: one project's failure must not orphan the
      // remaining projects' sync. Collect the error and keep going.
      try {
        const outcome = await this.linkAgent(agentName, {
          targets: linkable,
          dryRun: options?.dryRun,
          projectDir,
        });

        projectOutcomes.push({
          projectDir,
          results: outcome.results.map((r) => ({ target: r.target, result: r.result })),
          warnings: [...warnings, ...outcome.warnings],
        });
        syncedCount++;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        syncErrors.push(`${projectDir}: ${msg}`);
        // TODO: surface partial failures: include errors in the success report
        // or return error when syncErrors.length > 0 so callers can
        // distinguish full vs partial success.
        projectOutcomes.push({
          projectDir,
          results: [],
          warnings: [...warnings, `Sync failed for this project: ${msg}`],
        });
      }
    }

    if (syncErrors.length > 0) {
      logger.warning(
        `Sync for agent "${agentName}" completed with ${syncErrors.length} error(s): ${syncErrors.join("; ")}`,
      );
    }

    if (syncedCount === 0) {
      // All-failed is an error carrying diagnostics — never a clean
      // no-targets success. No-targets means nothing needed doing; error
      // means everything tried failed.
      if (syncErrors.length > 0) {
        return { status: "error", agent: agentName, errors: syncErrors, projects: projectOutcomes };
      }
      return { status: "no-targets", agent: agentName };
    }

    return {
      status: "success",
      agent: agentName,
      syncedCount,
      projects: projectOutcomes,
    };
  }

  async activateAgent(name: string, projectDir: string, options?: { dryRun?: boolean }): Promise<void> {
    if (!agentExists(name)) {
      throw new Error(`Agent "${name}" does not exist. Run: obagents create ${name}`);
    }

    const normDir = this.canonicalProjectDir(projectDir);

    // Dry-run previews skip the operation lock (torn-read tradeoff, see
    // TORN_READ_NOTE): side-effect-free but possibly torn under concurrent
    // mutation. No file or graph writes happen on this path.
    if (options?.dryRun) {
      const linkedAgents = await this.getAgentsForProject(normDir);
      if (!linkedAgents.includes(name)) {
        throw new Error(`Agent "${name}" is not linked to this project.`);
      }
      const targets = await this.getTargetsForAgent(name, normDir);
      if (targets.length === 0) {
        throw new Error(
          `Agent "${name}" has no linked targets in this project. ` +
            `Run: obagents link ${name} --target <tool>`,
        );
      }
      await this.targetEngine.applyTargets(name, normDir, targets, {
        rosterAgents: linkedAgents,
        activeAgent: name,
        dryRun: true,
        force: true,
      });
      return;
    }

    // Whole-operation lock like link/unlink: Target application plus the
    // graph commit serialize against concurrent links/unlinks, so files can
    // never stay flipped with stale metadata. The commit uses the lock-free
    // variant — the locking wrapper would deadlock on the already-held lock.
    return withLinkGraphLock(async () => {
      // In-lock re-validation: Agent existence and canonical Project
      // identity are resolved HERE, not before the lock. A concurrent
      // delete between the pre-check above and lock acquisition fails
      // instead of resurrecting, and a project root created in the gap
      // cannot fork a duplicate scope.
      if (!agentExists(name)) {
        throw new Error(`Agent "${name}" does not exist. Run: obagents create ${name}`);
      }
      const canonical = projectVault.resolveCanonicalProjectDir(projectDir);
      const linkedAgents = await this.getAgentsForProject(canonical);
      if (!linkedAgents.includes(name)) {
        throw new Error(`Agent "${name}" is not linked to this project.`);
      }
      const targets = await this.getTargetsForAgent(name, canonical);
      if (targets.length === 0) {
        throw new Error(
          `Agent "${name}" has no linked targets in this project. ` +
            `Run: obagents link ${name} --target <tool>`,
        );
      }

      // Byte-identical rollback: snapshot pre-command bytes so a later
      // failure restores them exactly. Re-applying would stamp fresh
      // `generated` markers and is never byte-identical.
      const byteSnapshots = new Map<string, { path: string; exists: boolean; bytes?: string }>();
      for (const key of targets) {
        if (byteSnapshots.has(key)) continue;
        const filePath = this.targetEngine.getAdapter(key)?.filePath?.(canonical);
        if (!filePath) continue;
        if (!fs.existsSync(filePath)) {
          byteSnapshots.set(key, { path: filePath, exists: false });
          continue;
        }
        try {
          byteSnapshots.set(key, { path: filePath, exists: true, bytes: await fs.readFile(filePath, "utf8") });
        } catch {
          byteSnapshots.set(key, { path: filePath, exists: true });
        }
      }

      try {
        await this.targetEngine.applyTargets(name, canonical, targets, {
          rosterAgents: linkedAgents,
          activeAgent: name,
          dryRun: false,
          force: true,
        });
        await this.graph.setActiveAgentLocked(canonical, name);
        const nonFileWarning = nonFileEffectWarning(targets);
        if (nonFileWarning) {
          logger.warning(`${nonFileWarning} (after activating "${name}").`);
        }
      } catch (err) {
        // Restore pre-command bytes for every touched file. Entries without
        // a snapshot (no file path — non-file effects only — or an
        // unreadable pre-command read) cannot be byte-restored: the MCP and
        // external registrations are left as the failed apply left them and
        // flagged via warning so `obagents diff` verifies them.
        const restoreFailures: string[] = [];
        for (const [key, snapshot] of byteSnapshots) {
          try {
            if (snapshot.exists && snapshot.bytes !== undefined) {
              await fs.writeFile(snapshot.path, snapshot.bytes, "utf8");
            } else if (!snapshot.exists) {
              await fs.rm(snapshot.path, { force: true });
            } else {
              restoreFailures.push(key);
            }
          } catch {
            restoreFailures.push(key);
          }
        }
        if (restoreFailures.length > 0) {
          const originalError = err instanceof Error ? err : new Error(String(err));
          logger.warning(
            `Activate for agent "${name}" in ${canonical} failed (${originalError.message}). ` +
              `File rollback incomplete for [${restoreFailures.join(", ")}] (no byte snapshot); ` +
              `run "obagents diff" to verify the current state before retrying.`,
          );
        }
        const nonFileWarning = nonFileEffectWarning(targets);
        if (nonFileWarning) logger.warning(`${nonFileWarning} (during recovery of failed activate for "${name}").`);
        throw err;
      }
    });
  }

  async getAgentsForProject(projectDir: string): Promise<string[]> {
    return this.graph.getAgentsForProject(projectDir);
  }

  async getTargetsForAgent(name: string, projectDir: string): Promise<SupportedTarget[]> {
    return this.graph.getTargetsForAgent(name, projectDir);
  }

  async getActiveAgentForProject(projectDir: string): Promise<string | undefined> {
    return this.graph.getActiveAgentForProject(projectDir);
  }

  async getProjectsForAgent(name: string): Promise<string[]> {
    return this.graph.getProjectsForAgent(name);
  }
}

export const vaultSyncEngine = new VaultSyncEngine();
export const vaultSync = vaultSyncEngine;
export const VaultSync = VaultSyncEngine;

export function listSupportedTargets(): readonly string[] {
  return CORE_TARGETS;
}

export function listUnlinkTargets(): readonly string[] {
  return SUPPORTED_TARGETS;
}


