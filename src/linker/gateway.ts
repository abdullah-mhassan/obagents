import { fs } from "../utils/fs.js";
import { logger } from "../utils/logger.js";
import {
  GLOBAL_CAPABLE_TARGETS,
  CORE_TARGETS,
  type SupportedTarget,
  type CoreTarget,
} from "../utils/constants.js";
import { DESCRIPTORS } from "./mappers/declarations.js";
import { manageMcpConfig, parseJsonc, resolveBinaryCommand } from "./mcp.js";
import { getAgentMcpConfig } from "./engine.js";
import { adapters } from "./adapters/mcp.js";
import { runCodexMcp, removeCodexRegistration, retireCodexBareEntry } from "./mappers/declarations.js";
import { codexMcpArgs } from "./codex-cli.js";
import { projectVault } from "../vault/project.js";

export interface GatewayStatusItem {
  key: SupportedTarget;
  name: string;
  status: "registered" | "missing";
  global: boolean;
}

export interface GatewayInstallOptions {
  dryRun?: boolean;
  projectDir?: string;
}

export async function installGateway(options?: GatewayInstallOptions): Promise<{ installed: string[]; errors: string[] }> {
  const installed: string[] = [];
  const errors: string[] = [];
  const bin = resolveBinaryCommand();
  let dir: string;
  try {
    dir = projectVault.resolveCanonicalProjectDir(options?.projectDir ?? process.cwd());
  } catch (err) {
    const msg = `Invalid project directory: ${err instanceof Error ? err.message : String(err)}`;
    return { installed: [], errors: [msg] };
  }
  // The same shared definition link and diff use: this project's per-project
  // entry, pinned to its directory. Gateway install and diff --fix therefore
  // converge instead of ping-ponging the pin.
  const expected = getAgentMcpConfig("gateway", dir);

  for (const descriptor of DESCRIPTORS) {
    if (
      !CORE_TARGETS.includes(descriptor.key as CoreTarget) ||
      !GLOBAL_CAPABLE_TARGETS.includes(descriptor.key as never)
    ) {
      continue;
    }

    if (descriptor.key === "codex") {
      if (!options?.dryRun) {
        try {
          const args = await codexMcpArgs(["mcp", "add", expected.name!, "--", bin, ...expected.args], dir);
          await runCodexMcp(args, dir);
          // Best-effort: retire the pre-per-project bare entry, which would
          // otherwise keep routing sessions to an unpinned gateway — managed
          // entries only, so a foreign user server survives.
          try {
            await retireCodexBareEntry(dir, bin);
          } catch (err) {
            logger.warning(
              `Legacy Codex MCP entry "obagents" could not be removed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          installed.push("codex");
        } catch (err) {
          const msg = `Codex MCP add failed: ${err instanceof Error ? err.message : String(err)}`;
          logger.warning(msg);
          errors.push(msg);
        }
      } else {
        installed.push("codex");
      }
      continue;
    }

    if ("mcp" in descriptor && descriptor.mcp) {
      const mcpSpec = descriptor.mcp;
      const configPath =
        typeof mcpSpec.configPath === "function"
          ? mcpSpec.configPath("")
          : mcpSpec.configPath;

      try {
        await manageMcpConfig({
          agentName: "gateway",
          projectDir: dir,
          configPath,
          format: mcpSpec.format,
          action: "link",
          dryRun: options?.dryRun,
          command: bin,
          args: expected.args,
          serverName: expected.name,
        });
        installed.push(descriptor.key);
      } catch (err) {
        const msg = `Failed to install gateway for ${descriptor.key}: ${err instanceof Error ? err.message : String(err)}`;
        logger.warning(msg);
        errors.push(msg);
      }
    }
  }

  return { installed, errors };
}

export async function uninstallGateway(options?: GatewayInstallOptions): Promise<{ uninstalled: string[]; errors: string[] }> {
  const uninstalled: string[] = [];
  const errors: string[] = [];
  let dir: string;
  try {
    dir = projectVault.resolveCanonicalProjectDir(options?.projectDir ?? process.cwd());
  } catch (err) {
    const msg = `Invalid project directory: ${err instanceof Error ? err.message : String(err)}`;
    return { uninstalled: [], errors: [msg] };
  }
  const expected = getAgentMcpConfig("gateway", dir);

  for (const descriptor of DESCRIPTORS) {
    if (
      !CORE_TARGETS.includes(descriptor.key as CoreTarget) ||
      !GLOBAL_CAPABLE_TARGETS.includes(descriptor.key as never)
    ) {
      continue;
    }

    if (descriptor.key === "codex") {
      if (!options?.dryRun) {
        try {
          await removeCodexRegistration(expected.name!, dir);
          try {
            await retireCodexBareEntry(dir, resolveBinaryCommand());
          } catch (err) {
            logger.warning(
              `Legacy Codex MCP entry "obagents" could not be removed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          uninstalled.push("codex");
        } catch (err) {
          const msg = `Codex MCP remove failed: ${err instanceof Error ? err.message : String(err)}`;
          logger.warning(msg);
          errors.push(msg);
        }
      } else {
        uninstalled.push("codex");
      }
      continue;
    }

    if ("mcp" in descriptor && descriptor.mcp) {
      const mcpSpec = descriptor.mcp;
      const configPath =
        typeof mcpSpec.configPath === "function"
          ? mcpSpec.configPath("")
          : mcpSpec.configPath;

      try {
        await manageMcpConfig({
          agentName: "gateway",
          projectDir: dir,
          configPath,
          format: mcpSpec.format,
          action: "unlink",
          dryRun: options?.dryRun,
          serverName: expected.name,
          // Explicit uninstall intent, but only our own wiring: "managed"
          // retires the legacy bare entry when it looks like ours and
          // preserves a foreign user server that happens to share the name.
          retireLegacyBare: "managed",
        });
        uninstalled.push(descriptor.key);
      } catch (err) {
        const msg = `Failed to uninstall gateway for ${descriptor.key}: ${err instanceof Error ? err.message : String(err)}`;
        logger.warning(msg);
        errors.push(msg);
      }
    }
  }

  return { uninstalled, errors };
}

export async function getGatewayStatus(projectDir?: string): Promise<GatewayStatusItem[]> {
  let dir: string;
  try {
    dir = projectVault.resolveCanonicalProjectDir(projectDir ?? process.cwd());
  } catch (err) {
    throw new Error(`Invalid project directory: ${err instanceof Error ? err.message : String(err)}`);
  }
  // One shared definition with link and diff: gateway status checks this
  // project's per-project entry, so the two commands always agree.
  const expected = getAgentMcpConfig("gateway", dir);
  const expectedBin = expected.command;
  const expectedArgs = expected.args;
  const expectedName = expected.name!;
  const items: GatewayStatusItem[] = [];

  for (const descriptor of DESCRIPTORS) {
    const key = descriptor.key;
    if (!CORE_TARGETS.includes(key as CoreTarget)) {
      continue;
    }
    const isGlobal = GLOBAL_CAPABLE_TARGETS.includes(key as never);

    if (key === "codex") {
      let isReg = false;
      try {
        const args = await codexMcpArgs(["mcp", "get", expectedName], dir);
        await runCodexMcp(args, dir);
        isReg = true;
      } catch {
        isReg = false;
      }
      items.push({
        key,
        name: descriptor.name,
        status: isReg ? "registered" : "missing",
        global: true,
      });
      continue;
    }

    const hasMcp = "mcp" in descriptor && descriptor.mcp;
    if (hasMcp) {
      const mcpSpec = descriptor.mcp!;
      const configPath =
        typeof mcpSpec.configPath === "function"
          ? mcpSpec.configPath(dir)
          : mcpSpec.configPath;

      let status: "registered" | "missing" = "missing";
      if (fs.existsSync(configPath)) {
        try {
          const raw = await fs.readFile(configPath, "utf8");
          const config = parseJsonc(raw);
          const adapter = adapters[mcpSpec.format];
          if (adapter) {
            const res = adapter.checkRegistration(config, expectedName, expectedBin, expectedArgs);
            if (res.status === "in-sync") {
              status = "registered";
            }
          }
        } catch {
          status = "missing";
        }
      }

      items.push({
        key,
        name: descriptor.name,
        status,
        global: isGlobal,
      });
    } else {
      items.push({
        key,
        name: descriptor.name,
        status: "missing",
        global: isGlobal,
      });
    }
  }

  return items;
}
