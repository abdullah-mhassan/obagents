import { join } from "node:path";
import { fs } from "../utils/fs.js";
import { DESCRIPTORS } from "./mappers/declarations.js";
import { vaultSyncEngine } from "../vault/sync.js";
import { projectVault } from "../vault/project.js";
import { parseJsonc, type McpFormat } from "./mcp.js";
import { targetAdapterEngine, getAgentMcpConfig, unifiedDiff, type DriftStatus } from "./engine.js";

export type { DriftStatus };
export { unifiedDiff };

export interface TargetDrift {
  key: string;
  name: string;
  filePath: string;
  status: DriftStatus;
  diff?: string;
}

export interface ProjectDrift {
  projectDir: string;
  targets: TargetDrift[];
  /**
   * Agents the Link Graph lists for this project (the Roster). When this is
   * non-empty but `targets` is empty, the graph claims links that cannot be
   * inspected — callers must fail loudly (non-zero exit naming the repair
   * command) instead of reporting a clean bill of health.
   */
  rosterAgents: string[];
}

import { adapters } from "./adapters/mcp.js";

function checkMcpRegistration(
  config: Record<string, unknown>,
  format: McpFormat,
  serverName: string,
  expectedCommand: string,
  expectedArgs: string[],
): { status: DriftStatus; diff?: string } {
  const adapter = adapters[format];
  if (!adapter) {
    return { status: "in-sync" };
  }
  return adapter.checkRegistration(config, serverName, expectedCommand, expectedArgs);
}

export async function diffProject(projectDir?: string): Promise<ProjectDrift> {
  const dir = projectVault.resolveCanonicalProjectDir(projectDir ?? process.cwd());
  const rosterAgents = await vaultSyncEngine.getAgentsForProject(dir);
  const activeAgent = (await vaultSyncEngine.getActiveAgentForProject(dir)) ?? rosterAgents[0];

  if (!activeAgent) {
    return { projectDir: dir, targets: [], rosterAgents };
  }

  const registeredTargetKeys = await vaultSyncEngine.getTargetsForAgent(activeAgent, dir);
  const rosterContext = { rosterAgents, activeAgent };
  const expectedMcp = getAgentMcpConfig(activeAgent, dir);


  const targets: TargetDrift[] = [];

  for (const key of registeredTargetKeys) {
    const descriptor = DESCRIPTORS.find((d) => d.key === key);
    const mapperName = descriptor?.name ?? key;
    const adapter = targetAdapterEngine.getAdapter(key);

    const filePath = adapter?.filePath
      ? adapter.filePath(dir)
      : descriptor && "relativePath" in descriptor
        ? join(dir, descriptor.relativePath)
        : join(dir, key);

    // 1. Check the target's own artifact (markdown block, or adapter-level check for custom mappers).
    // Guarded per Target: one failing artifact inspection reports this
    // target as drifted instead of aborting the whole Project diff.
    let artifactStatus: DriftStatus = "in-sync";
    let artifactDiff: string | undefined = undefined;
    try {
      const artifactResult = await targetAdapterEngine.diffTarget(
        activeAgent,
        dir,
        key,
        rosterContext,
      );
      artifactStatus = artifactResult.status;
      artifactDiff = artifactResult.diff;
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      // TODO: surface infrastructure errors with a distinct error status
      // instead of drifted; until then keep drifted but make clear --fix
      // re-runs link and will not auto-heal a broken inspection path.
      artifactStatus = "drifted";
      artifactDiff = `Artifact inspection failed for ${mapperName} (${key}): ${errMsg} (repair manually; --fix will not auto-heal inspection failures)`;
    }

    // 2. Check MCP server registration if target uses MCP
    let mcpStatus: DriftStatus = "in-sync";
    let mcpDiff: string | undefined = undefined;

    if (descriptor && "mcp" in descriptor && descriptor.mcp) {
      const configPath =
        typeof descriptor.mcp.configPath === "function"
          ? descriptor.mcp.configPath(dir)
          : descriptor.mcp.configPath;

      if (!fs.existsSync(configPath)) {
        mcpStatus = "missing";
        mcpDiff = `MCP server "${expectedMcp.name}" configuration file missing at ${configPath}`;
      } else {
        let raw: string | null = null;
        try {
          raw = await fs.readFile(configPath, "utf8");
        } catch (err: unknown) {
          const errMsg = err instanceof Error ? err.message : String(err);
          // TODO: surface unreadable files with a distinct error status;
          // until then keep drifted but note --fix will not auto-heal I/O failures.
          mcpStatus = "drifted";
          mcpDiff = `MCP configuration file at ${configPath} is unreadable: ${errMsg} (repair file manually; --fix will not auto-heal unreadable files)`;
        }
        if (raw !== null) {
          let parsedConfig: Record<string, unknown> | null = null;
          try {
            parsedConfig = parseJsonc(raw);
          } catch (err: unknown) {
            // One corrupt config attaches to the MCP side and falls through
            // to the shared combine step below: the artifact side is still
            // reported, and the remaining Targets are still inspected.
            // TODO: surface corrupt JSONC with a distinct error status;
            // until then keep drifted but note --fix re-reads and will not auto-heal it.
            const errMsg = err instanceof Error ? err.message : String(err);
            mcpStatus = "drifted";
            mcpDiff = `MCP configuration file at ${configPath} failed to parse: ${errMsg} (repair file manually; --fix will not auto-heal corrupt JSONC)`;
          }
          if (parsedConfig !== null) {
            const checkResult = checkMcpRegistration(
              parsedConfig,
              descriptor.mcp.format,
              expectedMcp.name!,
              expectedMcp.command,
              expectedMcp.args,
            );
            mcpStatus = checkResult.status;
            if (checkResult.diff) {
              mcpDiff = checkResult.diff;
            }
          }
        }
      }
    } else if (adapter?.checkDrift && !(descriptor && "custom" in descriptor && descriptor.custom)) {
      try {
        const checkResult = await adapter.checkDrift(dir, activeAgent);
        mcpStatus = checkResult.status;
        if (checkResult.diff) {
          mcpDiff = checkResult.diff;
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : String(err);
        // TODO: surface drift-check infrastructure errors distinctly; until
        // then keep drifted but note --fix will not auto-heal them.
        mcpStatus = "drifted";
        mcpDiff = `Drift check failed for ${mapperName} (${key}): ${errMsg} (repair manually; --fix will not auto-heal check failures)`;
      }
    }

    // Combine artifact and MCP statuses — report BOTH diffs when they exist
    // instead of masking one with the other.
    let finalStatus: DriftStatus = "in-sync";
    let finalDiff: string | undefined = undefined;

    if (artifactStatus === "missing") {
      finalStatus = "missing";
    } else if (artifactStatus === "drifted" || mcpStatus === "drifted" || mcpStatus === "missing") {
      finalStatus = "drifted";
      const parts: string[] = [];
      if (artifactStatus === "drifted" && artifactDiff) {
        parts.push(`Markdown drift:\n${artifactDiff}`);
      }
      if (mcpStatus !== "in-sync" && mcpDiff) {
        parts.push(`MCP registration drift: ${mcpDiff}`);
      }
      finalDiff = parts.length > 0 ? parts.join("\n\n") : "Configuration mismatch";
    }

    targets.push({
      key,
      name: mapperName,
      filePath,
      status: finalStatus,
      diff: finalDiff,
    });
  }

  return { projectDir: dir, targets, rosterAgents };
}

export interface FixResult {
  projectDir: string;
  fixed: string[];
}

export async function fixDrift(projectDir?: string): Promise<FixResult> {
  const dir = projectVault.resolveCanonicalProjectDir(projectDir ?? process.cwd());
  const { targets } = await diffProject(dir);
  const activeAgent = (await vaultSyncEngine.getActiveAgentForProject(dir)) ?? (await vaultSyncEngine.getAgentsForProject(dir))[0] ?? "hive";

  const fixed: string[] = [];
  for (const target of targets) {
    if (target.status === "in-sync") continue;
    await vaultSyncEngine.linkAgent(activeAgent, {
      targets: [target.key],
      force: true,
      projectDir: dir,
    });
    fixed.push(target.key);
  }

  return { projectDir: dir, fixed };
}
