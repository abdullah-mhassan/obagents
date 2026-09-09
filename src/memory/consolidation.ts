import { dirname } from "node:path";
import { agentExists } from "../vault/agent.js";
import { MEMORY_CHAR_LIMIT } from "../utils/constants.js";
import { getCoreFilePath } from "../vault/project.js";
import { fs } from "../utils/fs.js";
import { withFileLock } from "../utils/mutex.js";
import { getDbPath, type DatabaseType } from "./db.js";
import { MemoryStore } from "./store.js";
import { pruneStaleEpisodes } from "./decay.js";
import { encodeProjectTag, toScope } from "./project-tag.js";
import { normalizeRunId, normalizeUserId, type MemoryScope } from "./scope.js";

/**
 * Hermes-style write guard: reject entries that look like prompt injection,
 * credential exfiltration, or invisible Unicode before they reach the store.
 * Exact-duplicate rejection already happens via `findMemoryEpisodeByContent`.
 */
const INJECTION_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "instruction-like content aimed at the agent", re: /\b(ignore (all )?previous (instructions|rules)|disregard (all )?(prior|previous|your) (instructions|rules)|system prompt (override|injection)|you are now|new system message)\b/i },
  { label: "credential exfiltration", re: /\b(api[_-]?key|secret|token|password|bearer)\s*[:=]\s*\S{12,}/i },
  { label: "invisible Unicode control characters", re: /[\u200B-\u200F\u202A-\u202E\u2060-\u2064]/ },
];

export function assertSafeMemoryContent(text: string, context: string): void {
  for (const { label, re } of INJECTION_PATTERNS) {
    if (re.test(text)) {
      throw new Error(
        `Blocked ${context}: content matches a potential ${label} pattern. Remove instruction-like text, secrets, and invisible characters before saving.`,
      );
    }
  }
}

export async function checkMemoryOverflow(
  agent: string,
  scope: MemoryScope = {},
): Promise<boolean> {
  if (!agentExists(agent)) {
    throw new Error(`Agent "${agent}" does not exist. Run: obagents create ${agent}`);
  }
  const store = new MemoryStore(agent);
  try {
    return store.getConsolidationStatus(scope).needsConsolidation;
  } finally {
    store.close();
  }
}

async function readCorePath(path: string): Promise<string> {
  if (!fs.existsSync(path)) return "";
  return fs.readFile(path, "utf8");
}

async function readMemory(agent: string, projectDir?: string): Promise<string> {
  return readCorePath(getCoreFilePath(agent, "MEMORY.md", projectDir));
}

async function readUserPreferences(agent: string): Promise<string> {
  return readCorePath(getCoreFilePath(agent, "USER.md"));
}

/**
 * Shared pre-write contract for both consolidation paths: existence, char-cap,
 * and injection screening run BEFORE any file or episode write, so a rejection
 * leaves the target file byte-identical and writes zero archive episodes.
 */
function assertConsolidatable(agent: string, summary: string, noun: string, context: string): void {
  if (!agentExists(agent)) {
    throw new Error(`Agent "${agent}" does not exist. Run: obagents create ${agent}`);
  }
  if (summary.length > MEMORY_CHAR_LIMIT) {
    throw new Error(
      `${noun} (${summary.length} characters) exceeds the limit of ${MEMORY_CHAR_LIMIT}. Provide a shorter summary.`,
    );
  }
  // The guard lives in the core so every origin (MCP consolidate tool, CLI
  // --summary, CLI $EDITOR) is screened uniformly.
  assertSafeMemoryContent(summary, context);
}

/** Write the summary FIRST: a file-write failure leaves no episode behind. */
async function writeSummaryFirst(path: string, summary: string): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  await fs.writeFile(path, summary.endsWith("\n") ? summary : `${summary}\n`, "utf8");
}

interface StoreOptions {
  db?: DatabaseType;
  store?: MemoryStore;
}

/**
 * Shared store ownership: wrap an injected store/db without closing it,
 * close only stores this call created. The `await` is load-bearing —
 * returning the bare promise would let the finally close an owned store
 * before the locked body ever runs.
 */
async function withConsolidationStore<T>(
  agent: string,
  options: StoreOptions,
  fn: (store: MemoryStore) => Promise<T>,
): Promise<T> {
  const store = options.store ?? new MemoryStore(agent, options.db ? { db: options.db } : undefined);
  const ownsStore = !options.store && !options.db;
  try {
    return await fn(store);
  } finally {
    if (ownsStore) store.close();
  }
}

function consolidationResult(
  agent: string,
  archivedContent: string,
  summary: string,
  episodeId: number,
): ConsolidateResult {
  return { agent, archivedContent, summaryContent: summary, episodeId, dbPath: getDbPath(agent) };
}

export interface ConsolidateOptions {
  db?: DatabaseType;
  store?: MemoryStore;
  tags?: string | string[] | null;
  projectDir?: string;
  autoPrune?: boolean;
  /** Optional user dimension; omitted means local owner, never wildcard. */
  userId?: string | null;
  /** Optional run dimension; omitted means durable, never wildcard. */
  runId?: string | null;
}

export interface ConsolidateResult {
  agent: string;
  archivedContent: string;
  summaryContent: string;
  episodeId: number;
  dbPath: string;
}

export async function consolidateMemory(
  agent: string,
  summary: string,
  options: ConsolidateOptions = {},
): Promise<ConsolidateResult> {
  assertConsolidatable(agent, summary, "Consolidation summary", "consolidation summary");

  const memoryPath = getCoreFilePath(agent, "MEMORY.md", options.projectDir);
  return withConsolidationStore(agent, options, (store) =>
    withFileLock(memoryPath, async () => {
      const currentContent = await readMemory(agent, options.projectDir);

      // Scope Containment: one concrete scope drives BOTH the episode tag and
      // which memory rows get marked archived; toScope coerces an omitted
      // project to the Global Scope sentinel (legacy untagged rows included),
      // omitted user to local owner, omitted run to durable — never a wildcard.
      const scope = toScope(options.projectDir);
      const userId = normalizeUserId(options.userId);
      const runId = normalizeRunId(options.runId);

      // Tags follow the canonical compound format so project scoping matches
      // the `memory` rows this archive covers.
      const tags = options.tags ?? [encodeProjectTag("consolidation", scope), agent];

      await writeSummaryFirst(memoryPath, summary);

      const episode = store.addEpisode({
        source: "consolidation",
        content: currentContent,
        tags,
        userId,
        runId,
      });

      // Mark the archived `memory` rows as superseded by this consolidation
      // so decay/tree treat them as historical rather than active knowledge.
      // Per-scope: only this user/run/project's rows are covered; other scopes
      // stay Active Knowledge.
      store.markSupersededByConsolidation({ project: scope, userId, runId }, episode.id);

      if (options.autoPrune !== false) {
        await pruneStaleEpisodes(agent, { db: store.rawDb });
      }

      return consolidationResult(agent, currentContent, summary, episode.id);
    }),
  );
}

export { MEMORY_CHAR_LIMIT };

/** Core files addressable by consolidation (single source of truth). */
export const CONSOLIDATION_TARGETS = ["MEMORY", "USER"] as const;
export type ConsolidationTarget = (typeof CONSOLIDATION_TARGETS)[number];

/**
 * Coerce CLI/MCP input to a consolidation target: omitted means MEMORY,
 * casing is forgiven, anything else throws for the caller to report.
 */
export function parseConsolidationTarget(raw?: string | null): ConsolidationTarget {
  const upper = (raw ?? "MEMORY").toUpperCase();
  if (upper === "MEMORY" || upper === "USER") return upper;
  throw new Error(`Invalid core file "${raw}". Use MEMORY or USER.`);
}

/**
 * Single dispatch for both entry points (MCP `consolidate_agent`, CLI
 * `consolidate --core-file`): USER scope is always global, so the
 * project/user/run dimensions only ride along on the MEMORY path.
 */
export async function consolidateCoreFile(
  agent: string,
  target: ConsolidationTarget,
  summary: string,
  options: ConsolidateOptions = {},
): Promise<ConsolidateResult> {
  if (target === "USER") {
    return consolidateUserPreferences(agent, summary, {
      db: options.db,
      store: options.store,
      tags: options.tags,
      autoPrune: options.autoPrune,
    });
  }
  return consolidateMemory(agent, summary, options);
}

export interface ConsolidateUserPreferencesOptions {
  db?: DatabaseType;
  store?: MemoryStore;
  tags?: string | string[] | null;
  autoPrune?: boolean;
}

/**
 * Consolidate the agent's global user preferences (Ticket 07).
 *
 * Mirrors the MEMORY flow under the same safety contract — char-cap
 * validation, injection screening, file lock, write-summary-first, old
 * content archived as a global `consolidation` episode, prune after —
 * while marking nothing: preferences have no episode counterparts to
 * archive, so no `memory` rows are covered and other scopes stay Active.
 *
 * Always global: USER.md has no project-scoped variant, so there is no
 * projectDir/userId/runId — the archive episode lands in the Global Scope.
 * A rejection leaves USER.md byte-identical and writes zero episodes.
 */
export async function consolidateUserPreferences(
  agent: string,
  summary: string,
  options: ConsolidateUserPreferencesOptions = {},
): Promise<ConsolidateResult> {
  assertConsolidatable(agent, summary, "User preferences summary", "user preferences consolidation summary");

  const userPath = getCoreFilePath(agent, "USER.md");
  return withConsolidationStore(agent, options, (store) =>
    withFileLock(userPath, async () => {
      const currentContent = await readUserPreferences(agent);

      // Global consolidation episode, mirroring the MEMORY global tag shape.
      const tags = options.tags ?? [encodeProjectTag("consolidation", toScope(undefined)), agent];

      await writeSummaryFirst(userPath, summary);

      const episode = store.addEpisode({
        source: "consolidation",
        content: currentContent,
        tags,
      });

      // Mark nothing: preference bullets have no episode counterparts, so
      // consolidation here never retires `memory` rows in any scope.

      if (options.autoPrune !== false) {
        await pruneStaleEpisodes(agent, { db: store.rawDb });
      }

      return consolidationResult(agent, currentContent, summary, episode.id);
    }),
  );
}