import { z } from "zod";
import { mkdir, writeFile, readFile, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  NAME_PATTERN,
  SANITIZE_PATTERN,
  MEMORY_ENTRY_TYPES,
  STRUCTURED_MEMORY_VERSION,
  MAX_UPDATE_STATE_CHARS,
  SKILL_EPISODE_SNIPPET_CHARS,
} from "../../utils/constants.js";
import { getAgentDir } from "../../utils/paths.js";
import { recordMemoryEntry } from "../../memory/entry.js";
import { MAX_PROPOSE_RAW_CHARS, proposeAndRecord, proposeMemoryDrafts } from "../../memory/infer.js";
import { assertSafeMemoryContent } from "../../memory/consolidation.js";
import { compileAgentContext } from "../../vault/compiler.js";
import { optionalBoolean, withAgentContext, type RegisterToolsOptions } from "./utils.js";

export function registerMemoryTools(
  server: McpServer,
  agentName: string,
  options: RegisterToolsOptions = {},
): void {
  server.tool(
    "read_state",
    "Read the agent's full compiled state (SOUL, MEMORY, and USER).",
    {
      targetAgent: z.string().optional(),
      project: z.string().optional(),
    },
    withAgentContext(agentName, "read_state", options, async (_args, _store, servedProject, resolvedAgent) => {
      const compiled = await compileAgentContext(resolvedAgent, servedProject);
      return { memory: compiled.content };
    }),
  );

  server.tool(
    "update_state",
    "Record a structured memory entry (typed milestone) into the agent's deep-memory store. Requires `type` and `summary` (as of v" +
      STRUCTURED_MEMORY_VERSION +
      "), or pass `rawText` with messy notes to propose-and-record drafts through the same path. MEMORY.md remains the agent's readable prose view.",
    {
      type: z.enum(MEMORY_ENTRY_TYPES, {
        errorMap: () => ({
          message: `update_state now requires \`type\` and \`summary\` (as of v${STRUCTURED_MEMORY_VERSION}), or \`rawText\` to propose-and-record. Re-run \`obagents sync <agent>\` in this project to refresh the tool schema.`,
        }),
      }).optional(),
      summary: z.string().min(1, {
        message: `update_state now requires \`type\` and \`summary\` (as of v${STRUCTURED_MEMORY_VERSION}), or \`rawText\` to propose-and-record. Re-run \`obagents sync <agent>\` in this project to refresh the tool schema.`,
      }).max(MAX_UPDATE_STATE_CHARS, {
        message: `summary exceeds the ${MAX_UPDATE_STATE_CHARS}-character (~2KB) cap. Keep entries atomic — split into multiple update_state calls.`,
      }).optional(),
      rawText: z.string().min(1, {
        message: "rawText requires non-empty text. Paste messy notes to propose-and-record structured entries.",
      }).max(MAX_PROPOSE_RAW_CHARS, {
        message: `raw text exceeds the ${MAX_PROPOSE_RAW_CHARS}-character cap. Split the paste into smaller chunks.`,
      }).optional(),
      supersedes: z.number().int().positive().optional(),
      project: z.string().optional(),
      targetAgent: z.string().optional(),
      userId: z.string().optional(),
      runId: z.string().optional(),
      metadata: z.string().optional(),
    },
    withAgentContext(agentName, "update_state", options, async ({ type, summary, rawText, supersedes, userId, runId, metadata }, store, servedProject, resolvedAgent) => {
      // Project scope is the effective Project (per-call override folded in
      // by withAgentContext, canonicalized): handlers never read a raw
      // `project` arg directly, so scoping and the roster guard agree.
      const project = servedProject;
      if (rawText !== undefined) {
        if (type !== undefined || summary !== undefined) {
          throw new Error(
            "update_state accepts either `type`+`summary` or `rawText`, not both. Send one entry shape per call.",
          );
        }
        if (supersedes !== undefined) {
          throw new Error(
            "update_state `supersedes` applies to single typed entries only; omit it when recording from `rawText`.",
          );
        }
        return proposeAndRecord(resolvedAgent, rawText as string, {
          project,
          store,
          userId,
          runId,
          metadata,
        }).then(({ drafts, entries }) => ({ success: true as const, drafts, entries }));
      }

      if (!type || !summary) {
        throw new Error(
          `update_state now requires \`type\` and \`summary\` (as of v${STRUCTURED_MEMORY_VERSION}), or \`rawText\` to propose-and-record. Re-run \`obagents sync ${resolvedAgent}\` in this project to refresh the tool schema.`,
        );
      }

      if (summary.length > MAX_UPDATE_STATE_CHARS) {
        throw new Error(
          `summary exceeds the ${MAX_UPDATE_STATE_CHARS}-character (~2KB) cap. Keep entries atomic — split into multiple update_state calls.`,
        );
      }

      assertSafeMemoryContent(summary, "update_state entry");

      if (supersedes !== undefined) {
        const target = store.getEpisode(supersedes);
        if (!target || target.agent_name !== resolvedAgent) {
          throw new Error(`supersedes: episode #${supersedes} not found for agent "${resolvedAgent}".`);
        }
      }

      return recordMemoryEntry(resolvedAgent, type, summary, {
        project,
        supersedes,
        store,
        userId,
        runId,
        metadata,
      });
    }),
  );

  server.tool(
    "propose_state",
    "Propose 1..n typed draft Episodes from raw messy notes (local heuristic, no network, writes nothing). Confirm a draft by calling update_state with its type+summary.",
    {
      rawText: z.string().min(1, {
        message: "propose_state requires non-empty raw text. Paste messy notes to draft structured entries from.",
      }).max(MAX_PROPOSE_RAW_CHARS, {
        message: `raw text exceeds the ${MAX_PROPOSE_RAW_CHARS}-character cap. Split the paste into smaller chunks and propose each separately.`,
      }),
      targetAgent: z.string().optional(),
      project: z.string().optional(),
    },
    withAgentContext(agentName, "propose_state", options, async ({ rawText }) => {
      const drafts = proposeMemoryDrafts(rawText as string);
      return { drafts };
    }),
  );

  server.tool(
    "search_history",
    "Search the agent's long-term episodic memory via FTS5. Returns ranked episodes matching the query. Results include `superseded_by`; treat entries marked superseded as historical, not current.",
    {
      query: z.string(),
      limit: z.number().int().positive().max(100).optional(),
      top_k: z.number().int().positive().max(100).optional(),
      threshold: z.number().min(0).max(1).optional(),
      hybrid: z.boolean().optional(),
      global: z.boolean().optional(),
      targetAgent: z.string().optional(),
      project: z.string().optional(),
      userId: z.string().optional(),
      runId: z.string().optional(),
      metadataFilter: z.record(z.string()).optional(),
      unmirroredOnly: z.boolean().optional(),
    },
    withAgentContext(agentName, "search_history", options, async ({ query, limit, top_k, threshold, hybrid, global, userId, runId, metadataFilter, unmirroredOnly }, store, servedProject) => {
      const results = store.search(query, {
        limit: typeof limit === "number" ? limit : 10,
        top_k: typeof top_k === "number" ? top_k : undefined,
        threshold: typeof threshold === "number" ? threshold : undefined,
        hybrid: optionalBoolean(hybrid),
        project: global ? undefined : servedProject,
        global,
        userId,
        runId,
        metadataFilter: (metadataFilter ?? undefined) as Record<string, string> | undefined,
        unmirroredOnly: optionalBoolean(unmirroredOnly),
      });
      return { results };
    }),
  );

  server.tool(
    "learn_skill",
    "Save a skill as skills/<name>/SKILL.md inside the agent's vault and record an episode. The skill name must match ^[a-z0-9-_]+$.",
    {
      name: z.string(),
      protocol: z.string(),
      targetAgent: z.string().optional(),
      project: z.string().optional(),
    },
    withAgentContext(agentName, "learn_skill", options, async ({ name, protocol }, store, _servedProject, resolvedAgent) => {
      assertSafeMemoryContent(protocol, "learn_skill protocol");
      if (protocol.length > MAX_UPDATE_STATE_CHARS * 8) {
        throw new Error(
          `protocol exceeds the ${MAX_UPDATE_STATE_CHARS * 8}-character cap. Split the skill into smaller, focused skills.`,
        );
      }

      const skillName = name.toLowerCase().replace(SANITIZE_PATTERN, "");
      if (!NAME_PATTERN.test(skillName) || skillName.length === 0) {
        throw new Error(
          `Invalid skill name "${name}". Names may only contain lowercase letters, digits, hyphens, and underscores.`
        );
      }

      const skillDir = join(getAgentDir(resolvedAgent), "skills", skillName);
      const skillPath = join(skillDir, "SKILL.md");

      // Symlink guard: a pre-existing symlink at the skill path could redirect
      // the write anywhere on disk. Refuse to write through one.
      const existingStat = await lstat(skillPath).catch(() => null);
      if (existingStat?.isSymbolicLink()) {
        throw new Error(
          `Refusing to write skill "${skillName}": ${skillPath} is a symlink. Remove it first.`,
        );
      }

      try {
        const existingContent = await readFile(skillPath, "utf8");
        if (existingContent === protocol) {
          return { success: true, unchanged: true, path: skillPath };
        }
      } catch {
        // File does not exist or read failed; proceed to write and create episode.
      }

      await mkdir(skillDir, { recursive: true });
      await writeFile(skillPath, protocol, "utf8");

      const sha = createHash("sha1").update(protocol).digest("hex").slice(0, 8);
      const match = protocol.match(/description:\s*(.+)/);
      const rawSnippetText = match && match[1] ? match[1] : protocol;
      const flattened = rawSnippetText.replace(/\s+/g, " ").trim();
      const snippet =
        flattened.length > SKILL_EPISODE_SNIPPET_CHARS
          ? `${flattened.slice(0, SKILL_EPISODE_SNIPPET_CHARS)}...`
          : flattened;

      const pointerContent = `skill=${skillName} sha=${sha} chars=${protocol.length} "${snippet}"`;

      store.addEpisode({
        source: "skill",
        content: pointerContent,
        tags: ["skill", skillName],
      });

      return { success: true, path: skillPath };
    }),
  );
}
