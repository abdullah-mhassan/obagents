import { Command } from "commander";
import { checkbox } from "@inquirer/prompts";
import { listUnlinkTargets, vaultSyncEngine, RollbackFailedError } from "../vault/sync.js";
import { sanitizeName } from "./create.js";
import { logger } from "../utils/logger.js";
import { runCommand, selectAgent, fail, assertInteractive } from "./runner.js";
import { collectTarget, parseTargetOption } from "./link.js";
import { resolveCanonicalProjectDir } from "../vault/project.js";

export function createUnlinkCommand(): Command {
  const command = new Command("unlink");

  const supported = listUnlinkTargets().join(", ");

  command
    .description("Remove the agent's configuration from the target tool's settings in the current directory.")
    .argument("[agent]", "The name of the agent to unlink.")
    .option(
      "-t, --target <target>",
      `Target to unlink from (${supported}). Repeatable and comma-separated: --target cursor --target generic, or --target cursor,generic.`,
      collectTarget,
      [] as string[],
    )
    .option("--all", "Unlink from every target this agent is currently linked to in the current project.", false)

    .option("-p, --project <path>", "Project directory to unlink from. Defaults to the current directory; a subdirectory resolves to its ancestor project root.")
    .option("--dry-run", "Show what would be cleaned without making changes.", false)
    .action(
      runCommand(async (providedAgent: string | undefined, options: { target?: string | string[]; all?: boolean; dryRun?: boolean; project?: string }) => {
        if (options.project !== undefined && options.project.trim() === "") {
          fail("--project must not be empty.");
        }
        const agent = sanitizeName(providedAgent ?? (await selectAgent("Select an agent to unlink:")));

        const parsedTargets = parseTargetOption(options.target, listUnlinkTargets());
        if (parsedTargets && options.all) {
          fail("--target and --all are mutually exclusive.");
        }

        let targets: string[];
        if (parsedTargets) {
          targets = parsedTargets;
        } else if (options.all) {
          const projectDir = resolveCanonicalProjectDir(options.project ?? process.cwd());
          targets = await vaultSyncEngine.getTargetsForAgent(agent, projectDir);
          if (targets.length === 0) {
            fail(`Agent "${agent}" has no linked targets to unlink.`);
          }
        } else {
          assertInteractive("pass --target <target> or --all (or run interactively)");
          const selected = await checkbox({
            message: "Select target tools to unlink:",
            choices: listUnlinkTargets().map((t) => ({ name: t, value: t })),
          });
          if (selected.length === 0) {
            fail("No targets selected.");
          }
          targets = selected;
        }

        try {
          const outcome = await vaultSyncEngine.unlinkAgent(agent, {
            targets,
            dryRun: options.dryRun,
            projectDir: options.project,
          });

          for (const { key } of outcome.results) {
            if (options.dryRun) {
              logger.info(`[dry-run] ${key}: would clean`);
            } else {
              logger.success(`Unlinked ${agent} from ${key}`);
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

