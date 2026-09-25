import { Command } from "commander";
import { diffProject, fixDrift } from "../linker/diff.js";
import { resolveCanonicalProjectDir } from "../vault/project.js";
import { logger } from "../utils/logger.js";
import { runCommand, fail } from "./runner.js";

export function createDiffCommand(): Command {
  const command = new Command("diff");

  command
    .description(
      "Show drift between linked project files and the freshly compiled agent state. " +
        "Checks every target registered for the active agent in the link graph: markdown blocks and MCP registrations. " +
        "Reports each target as in-sync, drifted (with unified diff), or missing. Exits non-zero when anything is out of sync.",
    )
    .option("-p, --project <path>", "Project directory to inspect. Defaults to the current directory.")
    .option("--fix", "Re-link any drifted or missing targets to bring them back in sync. No-op when everything is already in sync.", false)
    .action(
      runCommand(async (options: { project?: string; fix?: boolean }) => {
        if (options.project !== undefined && options.project.trim() === "") {
          fail("--project must not be empty.");
        }
        const { projectDir, targets, rosterAgents } = await diffProject(options.project);

        if (targets.length === 0) {
          if (rosterAgents.length > 0) {
            // The Link Graph claims links (a Roster exists) but none of them
            // can be inspected — e.g. the agent side keys a subdirectory while
            // the project side lives at the root. A CI gate must not pass on
            // this state. With --fix, reconcile the Link Graph first (doctor
            // --fix), then re-inspect; without it, fail loudly and name the
            // repair command.
            if (options.fix) {
              const { repairLinkGraph } = await import("../vault/doctor.js");
              // Repair and retry on the canonical Project identity: a
              // subdirectory, relative, or symlinked spelling must converge
              // on the ancestor root instead of seeding a duplicate scope.
              const canonical = resolveCanonicalProjectDir(options.project ?? projectDir);
              await repairLinkGraph({ projectDir: canonical });
              const retry = await diffProject(canonical);
              if (retry.targets.length === 0) {
                if (retry.rosterAgents.length === 0) {
                  // Repair correctly pruned the Roster to empty: a clean
                  // no-links state, not drift.
                  logger.info(`No linked OB Agents targets found in ${retry.projectDir}.`);
                  return;
                }
                logger.error(
                  `Project in ${retry.projectDir} still claims linked agents (${retry.rosterAgents.join(", ")}) ` +
                    `but no linked targets could be inspected after "obagents doctor --fix".`,
                );
                process.exitCode = 1;
                return;
              }
              // Repaired into an inspectable state: fall through to the
              // normal drift loop below with the fresh inspection.
              targets.push(...retry.targets);
            } else {
              logger.error(
                `Project in ${projectDir} claims linked agents (${rosterAgents.join(", ")}) ` +
                  `but no linked targets could be inspected. The Link Graph disagrees with the agent stores. ` +
                  `Run "obagents doctor --fix" to reconcile the Link Graph.`,
              );
              process.exitCode = 1;
              return;
            }
          } else {
            logger.info(`No linked OB Agents targets found in ${projectDir}.`);
            return;
          }
        }

        let drift = 0;
        for (const target of targets) {
          if (target.status === "in-sync") {
            logger.success(`${target.name} (${target.key}) is in sync: ${target.filePath}`);
            continue;
          }

          drift++;
          if (target.status === "missing") {
            logger.warning(`${target.name} (${target.key}) has no OB Agents block: ${target.filePath}`);
            continue;
          }

          logger.warning(`${target.name} (${target.key}) has drifted: ${target.filePath}`);
          if (target.diff) {
            logger.raw(target.diff);
          }
        }

        if (drift === 0) {
          logger.success(`All ${targets.length} linked target(s) in sync.`);
          return;
        }

        if (options.fix) {
          const { fixed } = await fixDrift(resolveCanonicalProjectDir(options.project ?? projectDir));
          for (const key of fixed) {
            logger.success(`Re-linked ${key} back in sync.`);
          }
          logger.success(`Fixed ${fixed.length} target(s).`);
          return;
        }

        logger.info(`${drift} of ${targets.length} target(s) out of sync. Re-run with --fix, or: obagents link`);
        process.exitCode = 1;
      }),
    );

  return command;
}
