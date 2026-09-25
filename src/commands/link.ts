import { Command } from "commander";
import { checkbox } from "@inquirer/prompts";
import { vaultSyncEngine, listSupportedTargets, RollbackFailedError } from "../vault/sync.js";
import { sanitizeName } from "./create.js";
import { logger } from "../utils/logger.js";
import { runCommand, selectAgent, fail, assertInteractive } from "./runner.js";

export function collectTarget(value: string, previous: string[]): string[] {
  return [...(previous ?? []), value];
}

/**
 * Parses the repeatable `--target` flag into a de-duplicated Target list.
 * Accepts `--target cursor --target generic` and comma-separated
 * `--target cursor,generic` forms. Returns undefined when nothing was passed
 * so the caller falls back to the interactive multi-select.
 */
export function parseTargetOption(input?: string | string[], allowed?: readonly string[]): string[] | undefined {
  if (!input) return undefined;
  const list = Array.isArray(input) ? input : [input];
  const parsed = list
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (parsed.length === 0) return undefined;
  const deduped = [...new Set(parsed)];
  // Fail fast on typos with the supported list instead of surfacing late
  // engine errors after interactive/agent resolution.
  const supported = allowed ?? listSupportedTargets();
  for (const t of deduped) {
    if (!supported.includes(t)) {
      throw new Error(`Unsupported target "${t}". Supported: ${supported.join(", ")}.`);
    }
  }
  return deduped;
}

export function createLinkCommand(): Command {
  const command = new Command("link");

  const supported = listSupportedTargets().join(", ");

  command
    .description("Inject the compiled agent configuration into the target tool's settings in the current directory.")
    .argument("[agent]", "The name of the agent to link.")
    .option(
      "-t, --target <target>",
      `Target to link (${supported}). Repeatable and comma-separated: --target cursor --target generic, or --target cursor,generic. If omitted, prompts interactively.`,
      collectTarget,
      [] as string[],
    )
    .option("-p, --project <path>", "Project directory to link into. Defaults to the current directory; a subdirectory resolves to its ancestor project root.")
    .option("--dry-run", "Show what would be written without making changes.", false)
    .option("-f, --force", "Overwrite conflicting non-OB Agents content.", false)
    .option("--replace", "Replace existing target set instead of unioning.", false)
    .action(
      runCommand(async (providedAgent: string | undefined, options: { target?: string | string[]; project?: string; dryRun?: boolean; force?: boolean; replace?: boolean }) => {
        if (options.project !== undefined && options.project.trim() === "") {
          fail("--project must not be empty.");
        }
        const agent = sanitizeName(providedAgent ?? (await selectAgent("Select an agent to link:")));

        let targets = parseTargetOption(options.target);
        if (!targets) {
          assertInteractive("pass --target <target> (or run interactively)");
          targets = await checkbox({
            message: "Select target tools to link:",
            choices: listSupportedTargets().map((t) => ({ name: t, value: t })),
          });
          if (targets.length === 0) {
            fail("No targets selected.");
          }
        }

        try {
          const outcome = await vaultSyncEngine.linkAgent(agent, {
            targets,
            projectDir: options.project,
            dryRun: options.dryRun,
            force: options.force,
            replace: options.replace,
          });
          for (const warning of outcome.warnings) {
            logger.warning(warning);
          }
          for (const { key, result } of outcome.results) {
            if (options.dryRun) {
              logger.info(`[dry-run] ${key}: would ${result.action} ${result.filePath}`);
            } else {
              logger.success(`Linked ${agent} to ${key} (${result.action})`);
            }
          }
        } catch (err) {
          if (err instanceof RollbackFailedError) {
            fail(err.message);
          }
          throw err;
        }
      }),
    );

  return command;
}
