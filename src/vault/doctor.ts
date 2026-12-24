import { readdir } from "node:fs/promises";
import { getAgentDir, getAgentMetaPath, getAgentsDir, getRegistryPath, isSafeAgentName } from "../utils/paths.js";
import { fs } from "../utils/fs.js";
import { CorruptStoreError } from "../utils/errors.js";
import { type SupportedTarget } from "../utils/constants.js";
import {
  getAgentMeta,
  updateAgentMeta,
  type AgentMeta,
} from "./metadata.js";
import {
  projectVault,
  normalizeProjectPath,
  type ProjectConfig,
} from "./project.js";
import {
  readRegistry,
  updateRegistry,
  type AgentsRegistry,
} from "./registry.js";
import {
  clearLinkIntent,
  getLinkJournalPath,
  readLinkIntent,
  withLinkGraphLock,
  type LinkIntent,
  type LinkIntentOptions,
} from "./link-journal.js";

export type DoctorFindingKind =
  | "unfinished-intent"
  | "edge-missing-project-side"
  | "edge-missing-agent-side"
  | "registry-targets-mismatch"
  | "missing-registry-entry"
  | "registry-orphan"
  | "dangling-project-agent"
  | "active-agent-invalid"
  | "corrupt-store";

export interface DoctorFinding {
  kind: DoctorFindingKind;
  message: string;
  agent?: string;
  projectDir?: string;
}

export interface DoctorReport {
  findings: DoctorFinding[];
  clean: boolean;
}

export interface DoctorRepairResult {
  fixed: string[];
  before: DoctorReport;
  after: DoctorReport;
}

export interface DoctorOptions {
  projectDir?: string;
}

interface StoreSnapshot {
  metas: Map<string, AgentMeta | null | undefined>;
  /** Agents with a vault directory on disk (best-effort scan + existence checks). */
  agentDirs: Set<string>;
  registry: AgentsRegistry | null;
  projects: Map<string, ProjectConfig>;
  corruptPaths: Set<string>;
  /** Registry keys, directory names, or Roster entries that fail the Agent-name predicate. */
  invalidNames: Set<string>;
  intent: LinkIntent | null;
  corruptJournalPath: string | null;
}

function unionTargets(targets: string[]): string[] {
  return [...new Set(targets)];
}

function sameTargetSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((t) => set.has(t));
}

function metaTargets(meta: AgentMeta | null | undefined): string[] {
  if (!meta) return [];
  return unionTargets(meta.links.flatMap((l) => l.targets));
}

/**
 * Best-effort discovery of vault agents from the filesystem. The Registry
 * alone cannot enumerate agents: a crash between the Agent Metadata and
 * Registry writes leaves an agent the Registry never heard of. Falls back to
 * an empty list when the vault directory cannot be listed (including under
 * the in-memory file system used by unit tests).
 */
async function scanAgentDirs(): Promise<Set<string>> {
  try {
    const entries = await readdir(getAgentsDir(), { withFileTypes: true });
    return new Set(entries.filter((e) => e.isDirectory()).map((e) => e.name));
  } catch {
    return new Set();
  }
}

async function loadSnapshot(seedProjectDir?: string): Promise<StoreSnapshot> {
  const corruptPaths = new Set<string>();
  let corruptJournalPath: string | null = null;
  let intent: LinkIntent | null = null;
  try {
    intent = await readLinkIntent();
  } catch (err) {
    if (err instanceof CorruptStoreError) {
      corruptJournalPath = getLinkJournalPath();
    } else {
      throw err;
    }
  }

  let registry: AgentsRegistry | null = null;
  try {
    registry = await readRegistry();
  } catch (err) {
    if (err instanceof CorruptStoreError) {
      corruptPaths.add(getRegistryPath());
    } else {
      throw err;
    }
  }

  const agentDirs = await scanAgentDirs();
  // A directory whose name fails the Agent-name predicate owns no usable
  // vault state (every vault path join rejects it): treat it as an invalid
  // name, never as a known agent.
  const invalidNames = new Set<string>();
  for (const entry of [...agentDirs]) {
    if (!isSafeAgentName(entry)) {
      agentDirs.delete(entry);
      invalidNames.add(entry);
    }
  }
  const names = new Set<string>([
    ...agentDirs,
    ...Object.keys(registry?.agents ?? {}),
  ]);
  // The filesystem scan misses nothing on a real disk, but under the
  // in-memory file system (or a partially listed vault) agents known only
  // through project configs must still be covered.
  const metas = new Map<string, AgentMeta | null | undefined>();
  const projects = new Map<string, ProjectConfig>();
  const queue: string[] = [];

  if (seedProjectDir) {
    queue.push(normalizeProjectPath(seedProjectDir));
  }

  const readMeta = async (name: string): Promise<void> => {
    if (metas.has(name)) return;
    // A poisoned Registry key or Roster entry must not reach the storage
    // guard: record it as invalid and keep the snapshot load going.
    if (!isSafeAgentName(name)) {
      metas.set(name, undefined);
      invalidNames.add(name);
      return;
    }
    try {
      const meta = await getAgentMeta(name);
      metas.set(name, meta);
      if (!meta && fs.existsSync(getAgentDir(name))) {
        agentDirs.add(name);
      }
      for (const link of meta?.links ?? []) {
        queue.push(link.projectDir);
      }
    } catch (err) {
      if (err instanceof CorruptStoreError) {
        metas.set(name, undefined);
        corruptPaths.add(getAgentDir(name));
      } else {
        throw err;
      }
    }
  };

  const readProject = async (dir: string): Promise<void> => {
    if (projects.has(dir)) return;
    try {
      const config = await projectVault.getProjectConfig(dir);
      projects.set(dir, config);
      for (const agent of config.linkedAgents) {
        if (!names.has(agent)) {
          names.add(agent);
        }
      }
    } catch (err) {
      if (err instanceof CorruptStoreError) {
        corruptPaths.add(dir);
      } else {
        throw err;
      }
    }
  };

  for (const name of names) {
    await readMeta(name);
  }
  while (queue.length > 0) {
    const dir = queue.pop() as string;
    await readProject(dir);
    // Project configs can reference agents the Registry and the directory
    // scan never mentioned; pull their metadata in too (fixpoint).
    const config = projects.get(dir);
    for (const agent of config?.linkedAgents ?? []) {
      if (!metas.has(agent)) {
        names.add(agent);
        await readMeta(agent);
      }
    }
  }

  return {
    metas,
    agentDirs,
    registry,
    projects,
    corruptPaths,
    invalidNames,
    intent,
    corruptJournalPath,
  };
}

function isAgentKnown(
  snapshot: StoreSnapshot,
  name: string,
): boolean {
  // Invalid names own no vault state by definition (see loadSnapshot): they
  // are reported as corrupt and dropped, never resurrected or matched.
  if (!isSafeAgentName(name)) {
    return false;
  }
  return (
    snapshot.agentDirs.has(name) ||
    (snapshot.metas.get(name) ?? null) !== null ||
    snapshot.registry?.agents[name] !== undefined
  );
}

function deriveFindings(snapshot: StoreSnapshot): DoctorFinding[] {
  const findings: DoctorFinding[] = [];

  if (snapshot.intent) {
    const intent = snapshot.intent;
    findings.push({
      kind: "unfinished-intent",
      message:
        `Unfinished ${intent.action} of agent "${intent.agentName}" ` +
        `in ${intent.projectDir} (operation ${intent.opId}, started ${intent.startedAt}). ` +
        `The Link Graph stores may disagree.`,
      agent: intent.agentName,
      projectDir: intent.projectDir,
    });
  }
  if (snapshot.corruptJournalPath) {
    findings.push({
      kind: "corrupt-store",
      message:
        `Link intent journal at ${snapshot.corruptJournalPath} does not parse. ` +
        `Move it aside and retry; no repair will overwrite it.`,
    });
  }
  for (const path of snapshot.corruptPaths) {
    findings.push({
      kind: "corrupt-store",
      message:
        `Store at ${path} does not parse. ` +
        `Move it aside and retry; no repair will overwrite it.`,
    });
  }
  for (const name of snapshot.invalidNames) {
    findings.push({
      kind: "corrupt-store",
      message:
        `Agent name "${name}" is not a valid agent name. ` +
        `It is treated as missing: no metadata is loaded for it, and repair drops its Registry and Roster entries instead of resurrecting them.`,
    });
  }

  // Agent Metadata side of every edge.
  for (const [name, meta] of snapshot.metas) {
    if (!meta) continue;
    for (const link of meta.links) {
      const config = snapshot.projects.get(link.projectDir);
      if (!config) continue; // Corrupt project config: already reported, never touched.
      if (!config.linkedAgents.includes(name)) {
        findings.push({
          kind: "edge-missing-project-side",
          message:
            `Agent "${name}" records Targets [${link.targets.join(", ")}] ` +
            `in ${link.projectDir}, but that project's Project Config does not list "${name}".`,
          agent: name,
          projectDir: link.projectDir,
        });
      }
    }
    if (snapshot.registry) {
      const entry = snapshot.registry.agents[name];
      const expected = metaTargets(meta);
      if (!entry) {
        findings.push({
          kind: "missing-registry-entry",
          message:
            `Agent "${name}" owns vault state but the Registry has no entry for it.`,
          agent: name,
        });
      } else if (!sameTargetSet(entry.targets, expected)) {
        findings.push({
          kind: "registry-targets-mismatch",
          message:
            `Registry lists Targets [${entry.targets.join(", ")}] for agent "${name}", ` +
            `but its Agent Metadata resolves to [${expected.join(", ")}].`,
          agent: name,
        });
      }
    }
  }

  // Project Config side of every edge.
  for (const [dir, config] of snapshot.projects) {
    for (const agent of config.linkedAgents) {
      if (!isAgentKnown(snapshot, agent)) {
        findings.push({
          kind: "dangling-project-agent",
          message:
            `Project Config in ${dir} lists "${agent}", which owns no vault state.`,
          agent,
          projectDir: dir,
        });
        continue;
      }
      const meta = snapshot.metas.get(agent);
      if (meta === undefined) continue; // Corrupt metadata: already reported.
      if (!meta || !meta.links.some((l) => l.projectDir === dir)) {
        findings.push({
          kind: "edge-missing-agent-side",
          message:
            `Project Config in ${dir} lists "${agent}", but that agent's ` +
            `Agent Metadata records no edge to ${dir}.`,
          agent,
          projectDir: dir,
        });
      }
    }
    if (
      config.activeAgent !== undefined &&
      !config.linkedAgents.includes(config.activeAgent)
    ) {
      findings.push({
        kind: "active-agent-invalid",
        message:
          `Project Config in ${dir} names "${config.activeAgent}" as the active agent, ` +
          `but it is not in that project's Roster.`,
        agent: config.activeAgent,
        projectDir: dir,
      });
    }
  }

  // Registry entries pointing at nothing.
  if (snapshot.registry) {
    for (const name of Object.keys(snapshot.registry.agents)) {
      const meta = snapshot.metas.get(name);
      if (meta !== undefined && meta !== null) continue; // Healthy: covered above.
      if (meta === undefined) continue; // Corrupt metadata: already reported.
      if (snapshot.agentDirs.has(name)) continue; // Vault dir without its metadata file.
      findings.push({
        kind: "registry-orphan",
        message: `Registry has an entry for "${name}", which owns no vault state.`,
        agent: name,
      });
    }
  }

  return findings;
}

export async function checkLinkGraph(
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const snapshot = await loadSnapshot(options.projectDir);
  const findings = deriveFindings(snapshot);
  return { findings, clean: findings.length === 0 };
}

/**
 * Ensure the edge exists on both sides; roll-forward is idempotent. Reads
 * fresh state and writes a side only when that side is actually missing the
 * edge, so repairing a consistent vault is read-only.
 */
async function ensureEdgePresent(
  agent: string,
  projectDir: string,
  targets: string[],
  fixed: string[],
): Promise<void> {
  // An invalid name owns no writable metadata: report and skip instead of
  // aborting the repair (or resurrecting the edge). The dangling-entry and
  // Registry passes below drop its listings.
  if (!isSafeAgentName(agent)) {
    fixed.push(`Skipped "${agent}" in ${projectDir}: not a valid agent name (treated as missing).`);
    return;
  }
  try {
    const project = await projectVault.getProjectConfig(projectDir);
    if (!project.linkedAgents.includes(agent)) {
      await projectVault.updateProjectConfig(projectDir, (config) => {
        if (config.linkedAgents.includes(agent)) return config;
        return {
          ...config,
          linkedAgents: [...config.linkedAgents, agent],
          activeAgent: config.activeAgent ?? agent,
        };
      });
      fixed.push(`Project Config in ${projectDir} lists "${agent}" again.`);
    }
  } catch (err) {
    if (!(err instanceof CorruptStoreError)) throw err;
  }

  try {
    const meta = await getAgentMeta(agent);
    const link = meta?.links.find((l) => l.projectDir === projectDir);
    const missing =
      !link || targets.some((t) => !(link.targets as string[]).includes(t));
    if (missing) {
      await updateAgentMeta(agent, (current) => {
        const links = current.links.map((l) => ({
          projectDir: l.projectDir,
          targets: [...l.targets] as SupportedTarget[],
        }));
        const existing = links.find((l) => l.projectDir === projectDir);
        if (!existing) {
          links.push({
            projectDir,
            targets: unionTargets(targets) as SupportedTarget[],
          });
        } else {
          existing.targets = unionTargets([
            ...existing.targets,
            ...targets,
          ]) as SupportedTarget[];
        }
        return { ...current, links };
      });
      const label = targets.length > 0 ? ` [${targets.join(", ")}]` : "";
      fixed.push(`Agent Metadata for "${agent}" records ${projectDir}${label} again.`);
    }
  } catch (err) {
    if (!(err instanceof CorruptStoreError)) throw err;
  }
}

/**
 * Ensure the edge (or the given Targets on it) is gone; idempotent. Like
 * `ensureEdgePresent`, writes a side only when fresh reads show it needs it.
 */
async function ensureEdgeRemoved(
  agent: string,
  projectDir: string,
  targets: string[],
  fixed: string[],
  options: LinkIntentOptions = {},
): Promise<void> {
  // Same invalid-name rule as ensureEdgePresent: skip, never abort.
  if (!isSafeAgentName(agent)) {
    fixed.push(`Skipped "${agent}" in ${projectDir}: not a valid agent name (treated as missing).`);
    return;
  }
  let meta: AgentMeta | null;
  try {
    meta = await getAgentMeta(agent);
  } catch (err) {
    if (err instanceof CorruptStoreError) return;
    throw err;
  }
  if (!meta) return;
  const link = meta.links.find((l) => l.projectDir === projectDir);
  if (
    link &&
    targets.length > 0 &&
    !(link.targets as string[]).some((t) => targets.includes(t))
  ) {
    return; // None of the doomed Targets are present; the edge stays as-is.
  }
  // No remaining edge means the unlink already emptied it (or it never
  // existed): the project-side listing still has to go.

  const removesEdge =
    !link ||
    targets.length === 0 ||
    (link.targets as string[]).every((t) => targets.includes(t));
  if (link) {
    await updateAgentMeta(agent, (current) => {
      const links = current.links.map((l) => ({
        projectDir: l.projectDir,
        targets: [...l.targets] as SupportedTarget[],
      }));
      const index = links.findIndex((l) => l.projectDir === projectDir);
      if (index < 0) return current;
      if (targets.length === 0) {
        links.splice(index, 1);
      } else {
        const remaining = links[index]!.targets.filter((t) => !targets.includes(t));
        if (remaining.length === 0) {
          links.splice(index, 1);
        } else {
          links[index]!.targets = remaining;
        }
      }
      return { ...current, links };
    });
    fixed.push(
      targets.length > 0
        ? `Agent Metadata for "${agent}" drops Targets [${targets.join(", ")}] in ${projectDir}.`
        : `Agent Metadata for "${agent}" drops its edge to ${projectDir}.`,
    );
  }

  if (!options.keepProject && removesEdge) {
    try {
      const project = await projectVault.getProjectConfig(projectDir);
      if (project.linkedAgents.includes(agent)) {
        await projectVault.updateProjectConfig(projectDir, (config) => {
          if (!config.linkedAgents.includes(agent)) return config;
          return {
            ...config,
            linkedAgents: config.linkedAgents.filter((a) => a !== agent),
            activeAgent:
              config.activeAgent === agent ? options.activeAgent : config.activeAgent,
          };
        });
        fixed.push(`Project Config in ${projectDir} no longer lists "${agent}".`);
      }
    } catch (err) {
      if (!(err instanceof CorruptStoreError)) throw err;
    }
  }
}

/**
 * Reconciles the three stores. Never writes a store whose read failed
 * (corrupt stores are reported, not overwritten). Call only under
 * `withLinkGraphLock`; use `repairLinkGraph` otherwise.
 */
export async function repairLinkGraphLocked(
  options: DoctorOptions = {},
): Promise<DoctorRepairResult> {
  const before = await checkLinkGraph(options);
  const fixed: string[] = [];

  // A corrupt journal is evidence, not garbage: move it aside so the next
  // run starts clean, then converge the stores from their own contents.
  const journalPath = getLinkJournalPath();
  if (fs.existsSync(journalPath)) {
    try {
      await readLinkIntent();
    } catch (err) {
      if (err instanceof CorruptStoreError) {
        const backup = `${journalPath}.corrupt-${Date.now()}`;
        await fs.rename(journalPath, backup);
        fixed.push(`Unparseable link intent journal moved aside to ${backup}.`);
      } else {
        throw err;
      }
    }
  }

  // Roll the interrupted operation forward idempotently, then clear it.
  // The intent always outranks the union rule below: without it, an
  // interrupted unlink (metadata already dropped, project still listing)
  // would be "repaired" by resurrecting the removed edge.
  let intent = await readLinkIntent();
  if (intent && (!intent.projectDir || intent.projectDir.trim() === "")) {
    fixed.push(
      `Interrupted ${intent.action} of "${intent.agentName}" has an empty projectDir; manual triage required.`,
    );
    await clearLinkIntent();
    intent = null;
  }
  if (intent) {
    // Live path re-resolves inside the lock; replay must converge on the
    // same canonical identity or roster reads and edge keys diverge.
    const canonicalDir = projectVault.resolveCanonicalProjectDir(intent.projectDir);
    const agentAlive = (name: string): boolean =>
      isSafeAgentName(name) && fs.existsSync(getAgentMetaPath(name));
    if (intent.action === "link") {
      // Re-enforce the Roster guard persisted with the intent: a crash
      // between intent write and commit must not silently extend a
      // non-empty roster without explicit extension consent. Without
      // consent the partial edge is removed (pre-operation state), never
      // rolled forward.
      const guard = intent.options?.guardRoster;
      if (guard !== null && guard !== undefined && typeof guard === "object") {
        let currentRoster: string[] | null = null;
        try {
          currentRoster = (await projectVault.getProjectConfig(canonicalDir)).linkedAgents;
        } catch (err) {
          if (!(err instanceof CorruptStoreError)) throw err;
          // Unknown roster: fail closed, never treat as empty. Keep the
          // evidence for manual triage instead of rolling forward blind.
          // Skip only this intent replay; fall through to edge convergence
          // and Registry recomputation for the remaining projects.
          fixed.push(
            `Interrupted link of "${intent.agentName}" in ${intent.projectDir} left pending: ` +
              `Project Config unreadable, roster unknown; manual triage required.`,
          );
        }
        if (currentRoster !== null) {
        // Judge the pre-operation roster, not the partially written one:
        // the crashed operation may already have listed the agent. Consent
        // is required when OTHER agents were already present, unless this
        // was an idempotent relink of an existing member.
        const wasMember = guard.wasMember === true;
        const others = currentRoster.filter((a) => a !== intent.agentName);
        if (!wasMember && others.length > 0 && guard.extendRoster !== true) {
          await ensureEdgeRemoved(
            intent.agentName,
            canonicalDir,
            intent.targets,
            fixed,
            intent.options ?? {},
          );
          await clearLinkIntent();
          fixed.push(
            `Interrupted link of "${intent.agentName}" in ${intent.projectDir} was not completed: ` +
              `extending the non-empty roster requires extendRoster consent (guard re-enforced on replay).`,
          );
        } else if (!agentAlive(intent.agentName)) {
          await ensureEdgeRemoved(
            intent.agentName,
            canonicalDir,
            intent.targets,
            fixed,
            intent.options ?? {},
          );
          await clearLinkIntent();
          fixed.push(
            `Interrupted link of "${intent.agentName}" in ${intent.projectDir} was not completed: ` +
              `agent no longer exists (not resurrected).`,
          );
        } else {
          await ensureEdgePresent(intent.agentName, canonicalDir, intent.targets, fixed);
          await clearLinkIntent();
          fixed.push(
            `Completed the interrupted ${intent.action} of "${intent.agentName}" in ${intent.projectDir}.`,
          );
        }
        } // currentRoster === null: replay skipped, journal kept; convergence below still runs.
      } else if (!agentAlive(intent.agentName)) {
        await ensureEdgeRemoved(
          intent.agentName,
          canonicalDir,
          intent.targets,
          fixed,
          intent.options ?? {},
        );
        await clearLinkIntent();
        fixed.push(
          `Interrupted link of "${intent.agentName}" in ${intent.projectDir} was not completed: ` +
            `agent no longer exists (not resurrected).`,
        );
      } else {
        await ensureEdgePresent(intent.agentName, canonicalDir, intent.targets, fixed);
        await clearLinkIntent();
        fixed.push(
          `Completed the interrupted ${intent.action} of "${intent.agentName}" in ${intent.projectDir}.`,
        );
      }
    } else {
      // Unlink replay uses the same canonical identity as link replay:
      // roster reads and edge keys must converge even if the project root
      // appeared/moved between intent write and replay.
      await ensureEdgeRemoved(
        intent.agentName,
        canonicalDir,
        intent.targets,
        fixed,
        intent.options ?? {},
      );
      await clearLinkIntent();
      fixed.push(
        `Completed the interrupted ${intent.action} of "${intent.agentName}" in ${intent.projectDir}.`,
      );
    }
  }

  // Converge every edge the stores claim from either side. An edge survives
  // when either side records it; only project entries naming an agent with
  // no vault state anywhere are dropped.
  const snapshot = await loadSnapshot(options.projectDir);
  const edges = new Map<string, { agent: string; projectDir: string; targets: string[] }>();
  const edgeKey = (agent: string, projectDir: string): string => `${agent}\0${projectDir}`;
  for (const [name, meta] of snapshot.metas) {
    if (!meta) continue;
    for (const link of meta.links) {
      if (!snapshot.projects.has(link.projectDir)) continue; // Corrupt: reported, untouched.
      edges.set(edgeKey(name, link.projectDir), {
        agent: name,
        projectDir: link.projectDir,
        targets: [...link.targets],
      });
    }
  }
  for (const [dir, config] of snapshot.projects) {
    for (const agent of config.linkedAgents) {
      if (snapshot.corruptPaths.has(dir)) continue;
      if (!isAgentKnown(snapshot, agent)) continue; // Dangling: dropped below.
      const key = edgeKey(agent, dir);
      if (!edges.has(key)) {
        // Project-only listing with no agent-side edge and no known targets:
        // minting an empty-target edge would pass `checkLinkGraph` while
        // `sync` sees zero targets (a ghost edge). Drop the listing so the
        // operator re-links explicitly instead of trusting a hollow edge.
        // (Interrupted operations with real targets are rolled forward from
        // the intent record above, before this union rule runs.)
        let promoted: string | undefined;
        try {
          await projectVault.updateProjectConfig(dir, (current) => {
            const remaining = current.linkedAgents.filter((a) => a !== agent);
            // Unlink semantics: when siblings remain, promote the first
            // runnable one to Active Runtime Agent so the project keeps a
            // runnable agent; only an emptied Roster clears it. A non-runnable
            // remainder (unknown/invalid) never promotes.
            let activeAgent = current.activeAgent;
            if (current.activeAgent === agent) {
              // Refresh against the pruned remainder: the just-dropped name
              // still counts as known in the stale pre-repair snapshot.
              promoted = remaining.find((a) => isAgentKnown(snapshot, a) && a !== agent);
              activeAgent = promoted;
            }
            return { ...current, linkedAgents: remaining, activeAgent };
          });
        } catch (err) {
          // One unparseable Project never aborts the remaining repair or the
          // Registry recomputation below: report and move on. Same unreadable
          // file for every ghost agent in this dir — skip the rest of it.
          if (!(err instanceof CorruptStoreError)) throw err;
          fixed.push(
            `Project Config in ${dir} is unreadable; skipped ghost-edge pruning for "${agent}" and remaining agents in this project (manual triage required).`,
          );
          break;
        }
        fixed.push(
          `Project Config in ${dir} drops "${agent}" (listed without an agent-side edge and no recoverable targets; re-link to restore).` +
            (promoted !== undefined ? ` Active agent promoted to "${promoted}".` : ""),
        );
      }
    }
  }
  for (const edge of edges.values()) {
    await ensureEdgePresent(edge.agent, edge.projectDir, edge.targets, fixed);
  }

  // Drop project entries naming agents with no vault state anywhere.
  for (const [dir, config] of snapshot.projects) {
    if (snapshot.corruptPaths.has(dir)) continue;
    const dangling = config.linkedAgents.filter((a) => !isAgentKnown(snapshot, a));
    if (dangling.length === 0) continue;
    // Promote a fallback Active Runtime Agent when a dangling active agent
    // is dropped but siblings remain (unlink semantics). Remaining entries
    // are known by construction (dangling = !isAgentKnown), so the first
    // remainder is runnable.
    try {
      await projectVault.updateProjectConfig(dir, (current) => {
        const remaining = current.linkedAgents.filter((a) => !dangling.includes(a));
        let activeAgent = current.activeAgent;
        if (activeAgent !== undefined && dangling.includes(activeAgent)) {
          activeAgent = remaining.length > 0 ? remaining[0] : undefined;
        }
        return { ...current, linkedAgents: remaining, activeAgent };
      });
    } catch (err) {
      if (!(err instanceof CorruptStoreError)) throw err;
      fixed.push(
        `Project Config in ${dir} is unreadable; skipped dropping unknown agent(s) [${dangling.join(", ")}] (manual triage required).`,
      );
      continue;
    }
    fixed.push(
      `Project Config in ${dir} drops unknown agent(s) [${dangling.join(", ")}].`,
    );
  }

  // The active agent must be in the project's Roster; otherwise promote a
  // fallback sibling (unlink semantics) or clear it so an explicit `activate`
  // chooses the replacement. Guards on fresh `current` state — not the stale
  // pre-repair snapshot — so a promotion written by an earlier phase is never
  // overwritten back to undefined.
  for (const [dir, config] of snapshot.projects) {
    if (snapshot.corruptPaths.has(dir)) continue;
    const active = config.activeAgent;
    if (active === undefined) continue;
    const remaining = config.linkedAgents.filter((a) => isAgentKnown(snapshot, a));
    if (!remaining.includes(active)) {
      try {
        await projectVault.updateProjectConfig(dir, (current) => {
          if (current.activeAgent === undefined || current.linkedAgents.includes(current.activeAgent)) {
            return current;
          }
          const freshRemaining = current.linkedAgents.filter((a) => isAgentKnown(snapshot, a));
          if (freshRemaining.includes(current.activeAgent)) return current;
          return {
            ...current,
            activeAgent: freshRemaining.length > 0 ? freshRemaining[0] : undefined,
          };
        });
      } catch (err) {
        if (!(err instanceof CorruptStoreError)) throw err;
        fixed.push(
          `Project Config in ${dir} is unreadable; skipped clearing its dangling active agent "${active}" (manual triage required).`,
        );
        continue;
      }
      fixed.push(`Project Config in ${dir} clears its dangling active agent "${active}".`);
    }
  }

  // The Registry is derived state: recompute every entry from Agent Metadata.
  // Reload first so the edge convergence above is included, and write only
  // when the recomputed Registry actually differs.
  const converged = await loadSnapshot(options.projectDir);
  if (converged.registry) {
    const desired: AgentsRegistry = {
      ...converged.registry,
      agents: { ...converged.registry.agents },
    };
    const registryMessages: string[] = [];
    let registryChanged = false;
    for (const [name, meta] of converged.metas) {
      if (meta === undefined) continue; // Corrupt: reported, untouched.
      const expected = metaTargets(meta);
      const entry = desired.agents[name];
      if (!entry) {
        if (meta === null && !converged.agentDirs.has(name)) continue;
        desired.agents[name] = {
          createdAt: meta?.createdAt ?? new Date().toISOString(),
          targets: expected,
        };
        registryChanged = true;
        registryMessages.push(`Registry gains an entry for "${name}" [${expected.join(", ")}].`);
      } else if (!sameTargetSet(entry.targets, expected)) {
        desired.agents[name] = { ...entry, targets: expected };
        registryChanged = true;
        registryMessages.push(
          `Registry Targets for "${name}" recomputed to [${expected.join(", ")}].`,
        );
      }
    }
    for (const name of Object.keys(desired.agents)) {
      // Invalid Registry entries own no vault state: drop them instead of
      // leaving an orphan no repair can converge.
      if (!isSafeAgentName(name)) {
        delete desired.agents[name];
        registryChanged = true;
        registryMessages.push(`Registry drops its invalid entry for "${name}".`);
        continue;
      }
      const meta = converged.metas.get(name);
      if (meta !== undefined && meta !== null) continue; // Healthy.
      if (meta === undefined) continue; // Corrupt: reported, untouched.
      if (converged.agentDirs.has(name)) continue; // Vault dir without its metadata file.
      delete desired.agents[name];
      registryChanged = true;
      registryMessages.push(`Registry drops its orphan entry for "${name}".`);
    }
    if (registryChanged) {
      await updateRegistry(() => desired);
      fixed.push(...registryMessages);
    }
  }

  const after = await checkLinkGraph(options);
  return { fixed, before, after };
}

export async function repairLinkGraph(
  options: DoctorOptions = {},
): Promise<DoctorRepairResult> {
  return withLinkGraphLock(() => repairLinkGraphLocked(options));
}
