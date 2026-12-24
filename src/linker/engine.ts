import { join } from "node:path";
import type { AdapterResult, McpServerConfig, LinkContext, TargetAdapter } from "./types.js";
import { createMapper } from "./mappers/base.js";
import { DESCRIPTORS } from "./mappers/declarations.js";
import { compileAgentContext, compileRosterContext } from "../vault/compiler.js";
import { projectVault } from "../vault/project.js";
import type { SupportedTarget } from "../utils/constants.js";
import { fs } from "../utils/fs.js";

import { resolveBinaryCommand } from "./mcp.js";
import { getProjectMcpServerName, getProjectMcpServerArgs } from "./mcp-naming.js";
import { extractBlockContent } from "./blocks.js";

export { getProjectMcpServerName };

export type DriftStatus = "in-sync" | "drifted" | "missing";

export function unifiedDiff(actual: string, expected: string): string {
  const a = actual.split("\n");
  const b = expected.split("\n");
  const lcs = longestCommonSubsequence(a, b);

  const out: string[] = [];
  let i = 0;
  let j = 0;
  for (const [ai, bj] of lcs) {
    while (i < ai) out.push(`- ${a[i++]}`);
    while (j < bj) out.push(`+ ${b[j++]}`);
    out.push(`  ${a[i]}`);
    i++;
    j++;
  }
  while (i < a.length) out.push(`- ${a[i++]}`);
  while (j < b.length) out.push(`+ ${b[j++]}`);

  return out.join("\n");
}

function longestCommonSubsequence(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));

  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }

  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/**
 * The single shared definition of the MCP entry a project owns in every
 * target config. Each project gets its own key (`obagents-<projectHash>`)
 * pinned via `serve --project <dir>`, so two projects linked to the same
 * global target coexist instead of overwriting each other's pin. Link,
 * unlink, diff, and gateway status all derive name and args from here —
 * no surface may hard-code either.
 */
export function getAgentMcpConfig(_agentName?: string, projectDir?: string): McpServerConfig {
  const command = resolveBinaryCommand();
  if (!projectDir) {
    return { name: "obagents", command, args: ["serve"] };
  }
  // Canonicalize like link/diff (ancestor root), so every surface derives
  // the same per-project key and pin instead of ping-ponging. Note: projects
  // linked before ancestor-root canonicalization own a different hash —
  // consider retiring that orphan key on link (manual cleanup until migrated).
  const input = projectDir.trim() !== "" ? projectDir : process.cwd();
  let resolvedDir: string;
  try {
    resolvedDir = projectVault.resolveCanonicalProjectDir(input);
  } catch (err) {
    throw new Error(`Invalid project directory "${input}": ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    name: getProjectMcpServerName(resolvedDir),
    command,
    args: getProjectMcpServerArgs(resolvedDir),
  };
}

/**
 * Normalize empty/whitespace-only input to CWD and wrap FS canonicalization
 * failures with a user-friendly message. `canonicalizePath('')` rejects
 * empty input and non-ENOENT failures (ELOOP/ENOTDIR/EACCES) propagate, so
 * callers must not pass raw input straight through.
 */
function resolveEngineProjectDir(projectDir: string): string {
  const input = projectDir && projectDir.trim() !== "" ? projectDir : process.cwd();
  try {
    return projectVault.resolveCanonicalProjectDir(input);
  } catch (err) {
    throw new Error(`Invalid project directory "${input}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface TargetApplyOptions {
  rosterAgents?: string[];
  activeAgent?: string;
  dryRun?: boolean;
  force?: boolean;
}

export interface TargetRemoveOptions {
  dryRun?: boolean;
  otherAgentHasTarget?: boolean;
  forceCleanMcp?: boolean;
}

export interface TargetApplyResult {
  target: string;
  key: string;
  result: AdapterResult;
}

export interface TargetRemoveResult {
  target: string;
  key: string;
  cleaned: boolean;
}

function getDefaultAdapters(): TargetAdapter[] {
  return DESCRIPTORS.map(createMapper);
}

export class TargetAdapterEngine {
  private registry = new Map<SupportedTarget, TargetAdapter>();

  constructor(adapters: TargetAdapter[] = getDefaultAdapters()) {
    for (const adapter of adapters) {
      this.registry.set(adapter.key as SupportedTarget, adapter);
    }
  }

  getAdapter(key: string): TargetAdapter | undefined {
    return this.registry.get(key as SupportedTarget);
  }

  getAdapters(): TargetAdapter[] {
    return Array.from(this.registry.values());
  }

  private createContext(
    agentName: string,
    projectDir: string,
    targets: string[],
    rosterAgents: string[] = [],
    activeAgent?: string,
  ): LinkContext {
    return {
      agentName,
      projectDir,
      targets,
      async getRosterContent() {
        return compileRosterContext(rosterAgents, activeAgent, {
          extraAgents: [agentName],
          mode: "mcp",
        });
      },
      async getPassiveContent() {
        const roster = await compileRosterContext(rosterAgents, activeAgent, {
          extraAgents: [agentName],
          mode: "passive",
        });
        const compiled = await compileAgentContext(agentName, projectDir);
        return `${roster}\n\n${compiled.content}`;
      },
      async getAgentMcpConfig(): Promise<McpServerConfig> {
        return getAgentMcpConfig(agentName, projectDir);
      },
    };
  }

  async applyTarget(
    agentName: string,
    projectDir: string,
    targetKey: string,
    options?: TargetApplyOptions,
  ): Promise<TargetApplyResult> {
    const results = await this.applyTargets(agentName, projectDir, [targetKey], options);
    const res = results[0];
    if (!res) {
      throw new Error(`Target "${targetKey}" application returned no result.`);
    }
    return res;
  }

  async applyTargets(
    agentName: string,
    projectDir: string,
    targets: string[],
    options?: TargetApplyOptions,
  ): Promise<TargetApplyResult[]> {
    const resolvedDir = resolveEngineProjectDir(projectDir);
    const context = this.createContext(
      agentName,
      resolvedDir,
      targets,
      options?.rosterAgents,
      options?.activeAgent,
    );
    const results: TargetApplyResult[] = [];

    for (const key of targets) {
      const adapter = this.registry.get(key as SupportedTarget);
      if (!adapter) {
        throw new Error(`No mapper registered for target "${key}".`);
      }
      const result = await adapter.apply(context, {
        dryRun: options?.dryRun,
        force: options?.force,
      });
      results.push({ target: key, key, result });
    }

    return results;
  }

  async removeTarget(
    agentName: string,
    projectDir: string,
    targetKey: string,
    options?: TargetRemoveOptions,
  ): Promise<TargetRemoveResult> {
    const results = await this.removeTargets(agentName, projectDir, [targetKey], options);
    const res = results[0];
    if (!res) {
      throw new Error(`Target "${targetKey}" removal returned no result.`);
    }
    return res;
  }

  async removeTargets(
    agentName: string,
    projectDir: string,
    targets: string[],
    options?: TargetRemoveOptions,
  ): Promise<TargetRemoveResult[]> {
    const resolvedDir = resolveEngineProjectDir(projectDir);
    const context = this.createContext(agentName, resolvedDir, targets);
    const results: TargetRemoveResult[] = [];

    for (const key of targets) {
      const adapter = this.registry.get(key as SupportedTarget);
      if (!adapter) {
        throw new Error(`No mapper registered for target "${key}".`);
      }

      const removeResult = await adapter.remove(context, {
        dryRun: options?.dryRun,
        agentName,
        otherAgentHasTarget: options?.otherAgentHasTarget,
        forceCleanMcp: options?.forceCleanMcp,
      });

      results.push({ target: key, key, cleaned: removeResult.cleaned });
    }

    return results;
  }

  async getExpectedContent(
    agentName: string,
    projectDir: string,
    targetKey: string,
    rosterContext?: { rosterAgents?: string[]; activeAgent?: string },
  ): Promise<{ content: string; mcpConfig?: McpServerConfig }> {
    const resolvedDir = resolveEngineProjectDir(projectDir);
    const context = this.createContext(
      agentName,
      resolvedDir,
      [targetKey],
      rosterContext?.rosterAgents,
      rosterContext?.activeAgent,
    );
    const adapter = this.registry.get(targetKey as SupportedTarget);
    if (!adapter) {
      throw new Error(`No mapper registered for target "${targetKey}".`);
    }

    const descriptor = DESCRIPTORS.find((d) => d.key === targetKey);
    const isPassive = Boolean(descriptor && "passive" in descriptor && descriptor.passive);
    const content = isPassive ? await context.getPassiveContent() : await context.getRosterContent();
    const mcpConfig =
      descriptor && "mcp" in descriptor && descriptor.mcp
        ? await context.getAgentMcpConfig()
        : undefined;

    return { content: content.trim(), mcpConfig };
  }

  async diffTarget(
    agentName: string,
    projectDir: string,
    targetKey: string,
    rosterContext?: { rosterAgents?: string[]; activeAgent?: string },
  ): Promise<{ status: DriftStatus; diff?: string }> {
    const resolvedDir = resolveEngineProjectDir(projectDir);
    const adapter = this.registry.get(targetKey as SupportedTarget);
    const descriptor = DESCRIPTORS.find((d) => d.key === targetKey);

    if (descriptor && "custom" in descriptor && descriptor.custom) {
      if (adapter?.checkDrift) {
        return adapter.checkDrift(resolvedDir, agentName);
      }
      return { status: "in-sync" };
    }

    const filePath = adapter?.filePath
      ? adapter.filePath(resolvedDir)
      : descriptor && "relativePath" in descriptor
        ? join(resolvedDir, descriptor.relativePath)
        : join(resolvedDir, targetKey);

    if (!filePath || !fs.existsSync(filePath)) {
      return { status: "missing" };
    }

    const contents = await fs.readFile(filePath, "utf8");
    const actual = extractBlockContent(contents, agentName);
    const { content: expectedBlock } = await this.getExpectedContent(
      agentName,
      resolvedDir,
      targetKey,
      rosterContext,
    );

    if (actual === null) {
      return { status: "missing" };
    }
    if (actual !== expectedBlock) {
      return {
        status: "drifted",
        diff: unifiedDiff(actual, expectedBlock),
      };
    }

    return { status: "in-sync" };
  }
}

export const targetAdapterEngine = new TargetAdapterEngine();

