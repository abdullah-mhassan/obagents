import { REGISTRY_VERSION } from "../utils/constants.js";
import { getRegistryPath, getVaultRoot } from "../utils/paths.js";
import { fs } from "../utils/fs.js";
import { withFileLock } from "../utils/mutex.js";
import { CorruptStoreError } from "../utils/errors.js";

export interface AgentRegistryEntry {
  createdAt: string;
  targets: string[];
}

export interface AgentsRegistry {
  version: number;
  agents: Record<string, AgentRegistryEntry>;
}

export function emptyRegistry(): AgentsRegistry {
  return { version: REGISTRY_VERSION, agents: {} };
}

export async function readRegistry(): Promise<AgentsRegistry> {
  const path = getRegistryPath();
  if (!fs.existsSync(path)) {
    return emptyRegistry();
  }
  const raw = await fs.readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CorruptStoreError("registry", path);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CorruptStoreError("registry", path);
  }
  const record = parsed as Partial<AgentsRegistry>;
  if (typeof record.agents !== "object" || record.agents === null || Array.isArray(record.agents)) {
    throw new CorruptStoreError("registry", path);
  }
  for (const entry of Object.values(record.agents)) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof (entry as AgentRegistryEntry).createdAt !== "string"
    ) {
      throw new CorruptStoreError("registry", path);
    }
  }
  return {
    version: typeof record.version === "number" ? record.version : REGISTRY_VERSION,
    agents: record.agents as Record<string, AgentRegistryEntry>,
  };
}

export async function writeRegistry(registry: AgentsRegistry): Promise<void> {
  await fs.mkdir(getVaultRoot(), { recursive: true });
  await fs.writeFile(getRegistryPath(), JSON.stringify(registry, null, 2) + "\n", "utf8");
}

export function updateRegistry(
  patch: (registry: AgentsRegistry) => AgentsRegistry | Promise<AgentsRegistry>,
): Promise<AgentsRegistry> {
  return withFileLock(getRegistryPath(), async () => {
    const registry = await readRegistry();
    const next = await patch(registry);
    await writeRegistry(next);
    return next;
  });
}
