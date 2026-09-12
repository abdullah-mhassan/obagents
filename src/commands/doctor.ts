import { Command } from "commander";
import { checkLinkGraph, repairLinkGraph } from "../vault/doctor.js";
import { logger } from "../utils/logger.js";
import { runCommand } from "./runner.js";

export function createDoctorCommand(): Command {
  const command = new Command("doctor");

  command
    .description(
      "Check the Link Graph for disagreement between its three metadata stores " +
        "(Project Config, Agent Metadata, Registry) and for unfinished link operations. " +
        "Reports every disagreement and exits non-zero when any is found. " +
        "With --fix, rolls forward any unfinished operation, reconciles the stores, and re-checks.",
    )
    .option("-p, --project <path>", "Project directory to include. Defaults to the current directory.")
    .option("--fix", "Reconcile the disagreeing stores and re-check. No-op when everything is already consistent.", false)
    .action(
      runCommand(async (options: { project?: string; fix?: boolean }) => {
        const projectDir = options.project ?? process.cwd();

        if (options.fix) {
          const { fixed, after } = await repairLinkGraph({ projectDir });
          for (const line of fixed) {
            logger.success(line);
          }
          if (after.clean) {
            logger.success("Link Graph is consistent.");
            return;
          }
          for (const finding of after.findings) {
            logger.warning(finding.message);
          }
          logger.info(
            `${after.findings.length} disagreement(s) remain after repair. ` +
              `Corrupt stores must be moved aside by hand, then re-run with --fix.`,
          );
          process.exitCode = 1;
          return;
        }

        const report = await checkLinkGraph({ projectDir });
        if (report.clean) {
          logger.success("Link Graph is consistent.");
          return;
        }
        for (const finding of report.findings) {
          logger.warning(finding.message);
        }
        logger.info(
          `${report.findings.length} disagreement(s) found. Re-run with --fix to reconcile the Link Graph.`,
        );
        process.exitCode = 1;
      }),
    );

  return command;
}
