import { getAgentDir, getAgentMetaPath, isSafeAgentName } from "../utils/paths.js";
import { fs, writeJsonAtomic } from "../utils/fs.js";
import { normalizeProjectPath } from "./project.js";
import { type SupportedTarget } from "../utils/constants.js";
import { logger } from "../utils/logger.js";
import { withFileLock } from "../utils/mutex.js";
import { CorruptStoreError } from "../utils/errors.js";

export type AgentProjectLink = {
  projectDir: string;
  targets: SupportedTarget[];
};

export interface AgentMeta {
  name: string;
  createdAt: string;
  links: AgentProjectLink[];
}

async function writeAgentMetaFile(name: string, meta: AgentMeta): Promise<void> {
  await fs.mkdir(getAgentDir(name), { recursive: true });
  await writeJsonAtomic(getAgentMetaPath(name), meta);
}

export function initializeAgentMeta(name: string, meta: AgentMeta): Promise<void> {
  // Cross-process file lock, not the in-process chain: concurrent creators in
  // separate processes must serialize on this file like every other store.
  return withFileLock(getAgentMetaPath(name), () => writeAgentMetaFile(name, meta));
}

export function updateAgentMeta(
  name: string,
  patch: (meta: AgentMeta) => AgentMeta | Promise<AgentMeta>,
): Promise<AgentMeta> {
  return withFileLock(getAgentMetaPath(name), async () => {
    await migrateAgentMeta(name);
    const current = (await getAgentMeta(name)) ?? {
      name,
      createdAt: new Date().toISOString(),
      links: [],
    };
    const next = await patch(current);
    await writeAgentMetaFile(name, next);
    return next;
  });
}

function parseProjectsAndTargets(parsed: Record<string, unknown>): { normProjects: string[]; normTargets: SupportedTarget[] } {
  const rawProjects: string[] = Array.isArray(parsed.linkedProjects)
    ? (parsed.linkedProjects as string[])
    : Array.isArray(parsed.projects)
    ? (parsed.projects as string[])
    : [];
  const rawTargets: SupportedTarget[] = Array.isArray(parsed.linkedTargets)
    ? (parsed.linkedTargets as SupportedTarget[])
    : Array.isArray(parsed.targets)
    ? (parsed.targets as SupportedTarget[])
    : [];

  const normProjects = [...new Set(rawProjects.map((p) => normalizeProjectPath(p)))];
  const normTargets = [...new Set(rawTargets)] as SupportedTarget[];

  return { normProjects, normTargets };
}

function parseAgentMeta(name: string, parsed: Record<string, unknown>): AgentMeta {
  const agentName = typeof parsed.name === "string" ? parsed.name : name;
  const createdAt = typeof parsed.createdAt === "string" ? parsed.createdAt : new Date(0).toISOString();

  if (Array.isArray(parsed.links)) {
    const links: AgentProjectLink[] = parsed.links
      .map((l: unknown) => {
        const linkObj = (l && typeof l === "object" ? l : {}) as Record<string, unknown>;
        const rawDir = typeof linkObj.projectDir === "string" ? linkObj.projectDir : "";
        if (!rawDir.trim()) {
          // A malformed link with an empty projectDir must not silently bind
          // to process.cwd(). Drop it.
          logger.warning(`Dropped malformed link with empty projectDir for agent "${name}".`);
          return null;
        }
        return {
          projectDir: normalizeProjectPath(rawDir),
          targets: Array.isArray(linkObj.targets)
            ? ([...new Set(linkObj.targets)] as SupportedTarget[])
            : [],
        };
      })
      .filter((link): link is AgentProjectLink => link !== null);
    return { name: agentName, createdAt, links };
  }

  const { normProjects, normTargets } = parseProjectsAndTargets(parsed);

  const links: AgentProjectLink[] = normProjects.length > 0
    ? normProjects.map((p) => ({ projectDir: p, targets: [...normTargets] }))
    : [];

  return { name: agentName, createdAt, links };
}

export async function getAgentMeta(name: string): Promise<AgentMeta | null> {
  // An invalid or poisoned name owns no readable metadata: report it as
  // missing (null) so bulk scans (listing, doctor, sync) skip it instead of
  // aborting on the storage guard. Write paths (`updateAgentMeta`,
  // `initializeAgentMeta`) still reach `getAgentDir` and throw loudly.
  // Keep skip semantics only for bulk scans; direct callers should call
  // validateAgentName first.
  if (!isSafeAgentName(name)) {
    return null;
  }
  const path = getAgentMetaPath(name);
  if (!fs.existsSync(path)) {
    return null;
  }
  const raw = await fs.readFile(path, "utf8");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new CorruptStoreError("agent metadata", path);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new CorruptStoreError("agent metadata", path);
  }
  return parseAgentMeta(name, parsed);
}

export async function migrateAgentMeta(
  name: string,
): Promise<{ meta: AgentMeta | null; warnings: string[] }> {
  if (!isSafeAgentName(name)) {
    return { meta: null, warnings: [] };
  }
  const path = getAgentMetaPath(name);
  if (!fs.existsSync(path)) {
    return { meta: null, warnings: [] };
  }
  const raw = await fs.readFile(path, "utf8");
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new CorruptStoreError("agent metadata", path);
  }
  if (!parsed || typeof parsed !== "object") {
    throw new CorruptStoreError("agent metadata", path);
  }

  const isLegacy =
    !Array.isArray(parsed.links) ||
    "linkedTargets" in parsed ||
    "linkedProjects" in parsed;

  const warnings: string[] = [];

  if (isLegacy) {
    const { normProjects, normTargets } = parseProjectsAndTargets(parsed);

    let links: AgentProjectLink[] = [];
    if (normProjects.length > 0) {
      links = normProjects.map((p) => ({ projectDir: p, targets: [...normTargets] }));
    } else if (normTargets.length > 0) {
      const msg = `Discarded stale target(s) [${normTargets.join(", ")}] for agent "${name}" as they had no associated projects.`;
      logger.warning(msg);
      warnings.push(msg);
    }

    const migratedMeta: AgentMeta = {
      name: typeof parsed.name === "string" ? parsed.name : name,
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date(0).toISOString(),
      links,
    };

    await writeAgentMetaFile(name, migratedMeta);
    return { meta: migratedMeta, warnings };
  }

  const currentMeta = parseAgentMeta(name, parsed);
  return { meta: currentMeta, warnings: [] };
}



