import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { fs, writeJsonAtomic } from "../utils/fs.js";
import { canonicalizePath, getAgentDir } from "../utils/paths.js";
import { withFileLock } from "../utils/mutex.js";
import { CorruptStoreError } from "../utils/errors.js";

export interface ProjectConfig {
  activeAgent?: string;
  linkedAgents: string[];
}

export interface ProjectRef {
  path: string;
  hash: string;
  rootDir: string | null;
}

const PROJECT_CONFIG_FILE = ".obagents-project.json";

export class ProjectVault {
  normalizeProjectPath(projectDir: string): string {
    // One canonicalize-path helper for the whole Vault: realpath with a
    // nearest-existing-parent fallback, so a not-yet-created leaf or a
    // symlinked spelling converges on the same identity as the ancestor.
    // Empty input never falls back to cwd here: canonicalizePath throws on
    // empty, while the legacy resolve('') resolved to cwd. Callers needing
    // empty-to-default must use normalizeProjectOption/resolveHiveProjectDir.
    if (!projectDir || projectDir.trim() === "") throw new Error("projectDir must be a non-empty string path.");
    const resolved = canonicalizePath(projectDir).replace(/\\/g, "/");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  }

  getProjectHash(projectDir: string): string {
    const normalized = this.normalizeProjectPath(projectDir);
    return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  }

  findProjectRoot(dir: string): string | null {
    // Canonicalize each level before the exists check: a symlinked subdir
    // must discover the realpath root instead of minting a duplicate
    // `.obagents-project.json` beside it.
    let currentDir = canonicalizePath(dir);
    while (true) {
      const jsonPath = join(currentDir, PROJECT_CONFIG_FILE);
      if (fs.existsSync(jsonPath)) {
        return currentDir;
      }
      const parentDir = dirname(currentDir);
      if (parentDir === currentDir) {
        break;
      }
      currentDir = parentDir;
    }
    return null;
  }

  resolve(projectDir: string): ProjectRef {
    const path = this.normalizeProjectPath(projectDir);
    const hash = this.getProjectHash(projectDir);
    const rootDir = this.findProjectRoot(projectDir);
    return { path, hash, rootDir };
  }

  /**
   * The one canonical directory for a project: the discovered ancestor root
   * when the directory sits inside a linked project, otherwise the resolved
   * directory itself. Every link-graph store (Project Config on the project
   * side, Agent Metadata on the agent side) and every target file write must
   * key on this directory, so linking from a subdirectory stays reachable
   * from the root (activate/unlink/diff agree).
   */
  resolveCanonicalProjectDir(projectDir: string): string {
    // Realpath first so symlink spellings converge on one directory before
    // the ancestor-root lookup; the graph, target writes, and MCP pins then
    // key on the same dir. Non-symlink paths are unaffected (realpath is
    // identity there).
    const resolved = canonicalizePath(projectDir);
    return this.findProjectRoot(resolved) ?? resolved;
  }

  private getProjectConfigPath(projectDir: string): string {
    // Realpath-aware like findProjectRoot: a symlinked subdir must read the
    // root's config, not a phantom sibling.
    const canonical = canonicalizePath(projectDir);
    const rootDir = this.findProjectRoot(canonical);
    return join(rootDir ?? canonical, PROJECT_CONFIG_FILE);
  }

  async getProjectConfig(projectDir: string): Promise<ProjectConfig> {
    const path = this.getProjectConfigPath(projectDir);
    if (!fs.existsSync(path)) {
      return { linkedAgents: [] };
    }
    const raw = await fs.readFile(path, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CorruptStoreError("project config", path);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CorruptStoreError("project config", path);
    }
    const record = parsed as Partial<ProjectConfig>;
    if (record.linkedAgents !== undefined && !Array.isArray(record.linkedAgents)) {
      throw new CorruptStoreError("project config", path);
    }
    return {
      activeAgent: typeof record.activeAgent === "string" ? record.activeAgent : undefined,
      linkedAgents: record.linkedAgents ?? [],
    };
  }

  async writeProjectConfig(projectDir: string, config: ProjectConfig): Promise<void> {
    const path = this.getProjectConfigPath(projectDir);
    await writeJsonAtomic(path, config);
  }

  async updateProjectConfig(
    projectDir: string,
    patch: (config: ProjectConfig) => ProjectConfig | Promise<ProjectConfig>,
  ): Promise<ProjectConfig> {
    // Lock key and data file must agree: both derive from the same canonical
    // snapshot so a stale spelling cannot fork the lock from the write.
    // TODO: re-resolve inside the lock and reacquire if the ancestor root
    // appeared in between (two writers could otherwise lock different .lock
    // files for the same file). Full fix needs lock-key re-resolution.
    const canonical = this.resolveCanonicalProjectDir(projectDir);
    const path = this.getProjectConfigPath(canonical);
    return withFileLock(path, async () => {
      const current = await this.getProjectConfig(canonical);
      const next = await patch(current);
      await this.writeProjectConfig(canonical, next);
      return next;
    });
  }

  getCoreFilePath(name: string, file: string, projectDir?: string): string {
    if (file === "MEMORY.md" && projectDir) {
      const hash = this.getProjectHash(projectDir);
      return join(getAgentDir(name), "projects", hash, file);
    }
    return join(getAgentDir(name), file);
  }

  async ensureProjectMemoryExists(agentName: string, projectDir: string): Promise<string> {
    const hash = this.getProjectHash(projectDir);
    const projectMemoryDir = join(getAgentDir(agentName), "projects", hash);
    const memoryFilePath = join(projectMemoryDir, "MEMORY.md");
    const projectJsonPath = join(projectMemoryDir, "project.json");

    // The bootstrap is a read-modify-write of project.json (path + linkedAt).
    // Run it under the same lock domain as authoritative vault writes so two
    // processes first-linking agents to the same project cannot interleave.
    return withFileLock(projectJsonPath, async () => {
      if (!fs.existsSync(projectMemoryDir)) {
        await fs.mkdir(projectMemoryDir, { recursive: true });
      }

      if (!fs.existsSync(memoryFilePath)) {
        const { DEFAULT_MEMORY_TEMPLATE } = await import("./compiler.js");
        const populated = DEFAULT_MEMORY_TEMPLATE.replaceAll("{{AGENT_NAME}}", agentName);
        await fs.writeFile(memoryFilePath, populated, "utf8");
      }

      const absoluteNormalizedPath = this.normalizeProjectPath(projectDir);
      let linkedAt = new Date().toISOString();
      if (fs.existsSync(projectJsonPath)) {
        try {
          const existingContent = await fs.readFile(projectJsonPath, "utf8");
          const parsed: unknown = JSON.parse(existingContent);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>;
            if (typeof record.linkedAt === "string") {
              linkedAt = record.linkedAt;
            }
          }
        } catch {
          // A corrupt project.json gets replaced below (path + linkedAt are
          // derivable), but keep the read lenient so the bootstrap proceeds.
        }
      }

      const projectJson = {
        path: absoluteNormalizedPath,
        linkedAt,
      };
      await fs.writeFile(projectJsonPath, JSON.stringify(projectJson, null, 2), "utf8");

      return memoryFilePath;
    });
  }
}

export const projectVault = new ProjectVault();

/**
 * The one shared Roster/Project normalization helper for Hive entry points
 * (MCP `link_agent` pre-check plus enforcement, and the roster-check path
 * behind consolidate/load/consult).
 *
 * Both the per-call project and the server default go through the same
 * normalization, so downstream callers never receive an unnormalized
 * spelling with relative segments or symlink variants. An empty or
 * whitespace-only explicit project falls back to the server default instead
 * of silently coercing to the process working directory.
 */
export function normalizeProjectOption(
  explicit?: string,
  serverDefault?: string,
): string | undefined {
  if (explicit !== undefined && explicit.trim() !== "") {
    return projectVault.normalizeProjectPath(explicit.trim());
  }
  if (serverDefault !== undefined && serverDefault.trim() !== "") {
    return projectVault.normalizeProjectPath(serverDefault.trim());
  }
  return undefined;
}

/**
 * The effective Project directory for a Hive action: symmetric
 * normalization (see `normalizeProjectOption`), falling back to the process
 * working directory, resolved through the canonical Project resolver. Hive
 * pre-check messages and audit tags report this identity, and link
 * enforcement keys on it, so the two can never disagree (no subdirectory
 * spelling in messages while enforcement runs on the ancestor root).
 */
export function resolveHiveProjectDir(explicit?: string, serverDefault?: string): string {
  const normalized =
    normalizeProjectOption(explicit, serverDefault) ?? projectVault.normalizeProjectPath(process.cwd());
  return projectVault.resolveCanonicalProjectDir(normalized);
}

// Backward-compatible function exports delegating to projectVault singleton
export function normalizeProjectPath(projectDir: string): string {
  return projectVault.normalizeProjectPath(projectDir);
}

export function getProjectHash(projectDir: string): string {
  return projectVault.getProjectHash(projectDir);
}

export function findProjectRoot(dir: string): string | null {
  return projectVault.findProjectRoot(dir);
}

export function resolveCanonicalProjectDir(projectDir: string): string {
  return projectVault.resolveCanonicalProjectDir(projectDir);
}

export function getProjectConfig(projectDir: string): Promise<ProjectConfig> {
  return projectVault.getProjectConfig(projectDir);
}

export function writeProjectConfig(projectDir: string, config: ProjectConfig): Promise<void> {
  return projectVault.writeProjectConfig(projectDir, config);
}

export function getCoreFilePath(name: string, file: string, projectDir?: string): string {
  return projectVault.getCoreFilePath(name, file, projectDir);
}

export function ensureProjectMemoryExists(agentName: string, projectDir: string): Promise<string> {
  return projectVault.ensureProjectMemoryExists(agentName, projectDir);
}
