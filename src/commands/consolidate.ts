import { Command } from "commander";
import { checkMemoryOverflow, consolidateCoreFile, parseConsolidationTarget, type ConsolidationTarget } from "../memory/consolidation.js";
import { agentExists } from "../vault/agent.js";
import { editor } from "@inquirer/prompts";
import { sanitizeName } from "./create.js";
import { logger } from "../utils/logger.js";
import { runCommand, selectAgent, fail, resolveProjectDir, assertInteractive } from "./runner.js";

export function createConsolidateCommand(): Command {
  const command = new Command("consolidate");

  command
    .description(
      "Archive the agent's current MEMORY.md as an episode in long-term memory and replace it with a summary.",
    )
    .argument("[agent]", "The name of the agent to consolidate.")
    .option("-s, --summary <text>", "The summary text that will replace the consolidated file.")
    .option("--tags <tags>", "Comma-separated tags for the archived episode.", undefined)
    .option("-g, --global", "Target the vault instead of the current project.")
    .option("-p, --project <path>", "Target a specific project.")
    .option("-f, --core-file <file>", "Core file to consolidate: MEMORY (default) or USER (always global scope).", "MEMORY")
    .action(
      runCommand(async (providedAgent: string | undefined, options: { summary?: string; tags?: string; global?: boolean; project?: string; coreFile?: string }) => {
        const agent = sanitizeName(providedAgent ?? (await selectAgent("Select an agent to consolidate:")));

        if (!agentExists(agent)) {
          fail(`Agent "${agent}" does not exist. Run: obagents create ${agent}`);
        }

        let coreFile: ConsolidationTarget;
        try {
          coreFile = parseConsolidationTarget(options.coreFile);
        } catch {
          fail(`Invalid --core-file "${options.coreFile}". Use MEMORY or USER.`);
        }

        const projectDir = await resolveProjectDir(agent, options);

        let summary = options.summary;
        if (summary === undefined) {
          assertInteractive("pass --summary <text> (or run interactively)");
          summary = await editor({
            message: `Please write a concise summary to replace the current ${coreFile}.md:`,
          });
        }

        if (!summary || summary.trim().length === 0) {
          fail("A summary is required to consolidate memory.");
        }

        const tags = options.tags
          ? options.tags.split(",").map((t) => t.trim()).filter(Boolean)
          : undefined;

        if (coreFile === "USER") {
          const outcome = await consolidateCoreFile(agent, coreFile, summary, { tags });
          logger.success(
            `Consolidated agent "${agent}". Archived ${outcome.archivedContent.length} characters as episode #${outcome.episodeId}. USER.md replaced with summary.`,
          );
          return;
        }

        const needsConsolidation = await checkMemoryOverflow(agent, { project: projectDir });
        if (needsConsolidation) {
          logger.warning(
            "Agent memory contains enough unconsolidated entries or redundant near-duplicates to warrant consolidation; archiving MEMORY.md and replacing it with the provided summary.",
          );
        }

        const outcome = await consolidateCoreFile(agent, coreFile, summary, { tags, projectDir });
        logger.success(
          `Consolidated agent "${agent}". Archived ${outcome.archivedContent.length} characters as episode #${outcome.episodeId}. MEMORY.md replaced with summary.`,
        );
      }),
    );

  return command;
}