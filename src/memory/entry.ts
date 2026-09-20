/**
 * Deep Episode-writer interface for structured `memory` entries.
 *
 * Owns the full record lifecycle in one place — dedup against existing
 * content, the episode insert, the prose mirror into MEMORY.md, and the
 * consolidation-verdict derivation — so write rules cannot drift between
 * layers. Transport adapters only screen input and delegate here.
 */

import type { DatabaseType } from "./db.js";
import { MemoryStore } from "./store.js";
import { encodeProjectTag, toScope } from "./project-tag.js";
import { normalizeRunId, normalizeUserId, normalizeMetadata } from "./scope.js";
import { appendMemoryBullet, type AppendMemoryResult } from "./prose-memory.js";
import { appendUserPreferenceBullet, isPreferenceLike } from "./preferences.js";
import { assertSafeMemoryContent } from "./consolidation.js";
import type { Episode } from "./schema.js";
import { MIRRORED_IN_PROSE, UNMIRRORED_IN_PROSE } from "./schema.js";
import { CONSOLIDATION_TRIGGER_THRESHOLD, GLOBAL_PROJECT_TAG } from "../utils/constants.js";

export interface RecordMemoryEntryOptions {
  /** Project scope for containment and tagging; undefined means Global Scope. */
  project?: string;
  supersedes?: number | null;
  store?: MemoryStore;
  db?: DatabaseType;
  /** Optional user dimension; omitted means local owner, never wildcard. */
  userId?: string | null;
  /** Optional run dimension; omitted means durable, never wildcard. */
  runId?: string | null;
  /** Optional freeform metadata stored alongside the Episode. */
  metadata?: string | Record<string, unknown> | null;
}

export interface RecordMemoryEntryResult {
  success: true;
  entryId: number;
  type: string;
  supersedes: number | null;
  project: string;
  userId: string | null;
  runId: string | null;
  needsConsolidation: boolean;
  rowsSinceConsolidation: number;
  threshold: number;
  nearDuplicates: number;
  duplicate?: true;
  memoryAppended?: boolean;
  memorySkipped?: AppendMemoryResult["skipped"];
  memoryFull?: true;
  /** USER.md mirror outcome; only set for preference-like entries. */
  userPreferenceAppended?: boolean;
  userPreferenceSkipped?: AppendMemoryResult["skipped"];
  userPreferencesFull?: true;
  guidance?: string;
}

/**
 * Record one typed structured entry for `agentName`. When an identical
 * (content + scope + type + user + run) `memory` episode already exists and
 * has not been superseded, nothing is written and the duplicate-shaped result
 * reports the existing row; otherwise a fresh episode is inserted, mirrored
 * into the agent's prose working memory, and — when the summary is
 * preference-like — also into the agent's global user preferences (USER.md),
 * and reported with consolidation verdict fields. The store is closed only
 * when this call created it. Omitted user means local owner, omitted run
 * means durable, omitted project means Global Scope — never a wildcard.
 *
 * Injection/secret screening runs before any write: a rejected summary throws
 * and leaves the store plus both prose files byte-identical.
 */
export async function recordMemoryEntry(
  agentName: string,
  type: string,
  summary: string,
  opts: RecordMemoryEntryOptions = {},
): Promise<RecordMemoryEntryResult> {
  const ownedStore =
    opts.store ?? new MemoryStore(agentName, opts.db ? { db: opts.db } : undefined);
  try {
    // Screen before any write so poisoned content never reaches the store or
    // either prose mirror (MEMORY.md, USER.md): a rejection leaves the store
    // and both files byte-identical.
    assertSafeMemoryContent(summary, "update_state entry");

    const scopedProject = toScope(opts.project);
    const userId = normalizeUserId(opts.userId);
    const runId = normalizeRunId(opts.runId);
    const metadata = normalizeMetadata(opts.metadata);

    const existing = ownedStore.findMemoryEpisodeByContent(
      summary,
      { project: scopedProject, userId, runId },
      type,
    );
    if (existing) {
      const status = ownedStore.getConsolidationStatus({ project: scopedProject, userId, runId });
      return {
        success: true,
        entryId: existing.id,
        type,
        supersedes: opts.supersedes ?? null,
        project: scopedProject,
        userId,
        runId,
        needsConsolidation: status.needsConsolidation,
        rowsSinceConsolidation: status.rowsSinceConsolidation,
        threshold: CONSOLIDATION_TRIGGER_THRESHOLD,
        nearDuplicates: status.nearDuplicates,
        duplicate: true,
      };
    }

    const tags = encodeProjectTag(type, scopedProject);
    // Defer the JSONL mirror (skipJsonlMirror) so the row can be marked with
    // its final mirrored_in_prose flag first — otherwise the mirror would
    // persist a stale NULL line alongside the corrected one.
    const episode = ownedStore.addEpisode({
      source: "memory",
      content: summary,
      tags,
      // Ticket 02: thread the encode-site values so the typed-scope columns
      // dual-write from the same type/scope the legacy tag was built with.
      entryType: type,
      project: scopedProject,
      supersedes: opts.supersedes ?? null,
      userId,
      runId,
      metadata,
      skipJsonlMirror: true,
    });

    const status = ownedStore.getConsolidationStatus({ project: scopedProject, userId, runId });

    // Refresh the agent's prose working-memory file so the passive/shared
    // MEMORY.md view sees the freshly recorded entry without waiting for
    // consolidation. Best-effort and idempotent: a duplicate bullet, or a
    // write that would exceed MEMORY_CHAR_LIMIT, is skipped rather than
    // corrupting the file. The FTS5 store above remains the source of truth.
    let memoryAppended = false;
    let memorySkipped: "duplicate" | "char-limit" | null = null;
    try {
      const memoryProject = scopedProject === GLOBAL_PROJECT_TAG ? undefined : scopedProject;
      const res = await appendMemoryBullet(agentName, memoryProject, type, summary);
      memoryAppended = res.appended;
      memorySkipped = res.skipped;
    } catch {
      // Never fail an otherwise-successful episode write because the prose
      // mirror could not be refreshed.
    }

    // Preference auto-extract (Ticket 02): preference-like entries additionally
    // mirror to the agent-global USER.md so style taught once follows the
    // user to every Project. Same idempotent + char-capped contract as the
    // MEMORY.md mirror; a refusal leaves USER.md byte-identical while the
    // episode and the MEMORY.md mirror proceed independently.
    let userPreferenceAppended = false;
    let userPreferenceSkipped: "duplicate" | "char-limit" | null = null;
    if (isPreferenceLike(summary)) {
      try {
        const res = await appendUserPreferenceBullet(agentName, type, summary);
        userPreferenceAppended = res.appended;
        userPreferenceSkipped = res.skipped;
      } catch {
        // Best-effort like the MEMORY.md mirror above.
      }
    }

    // Ticket 06: mark mirrored only when the MEMORY.md mirror actually
    // appended. Skipped (duplicate/char-limit) or failed mirrors stay 0 so
    // they still surface under unmirroredOnly. Pre-v5 NULL rows are untouched
    // legacy state and likewise stay visible.
    let mirroredRow: Episode = episode;
    try {
      ownedStore.setEpisodeMirrored(episode.id, memoryAppended ? MIRRORED_IN_PROSE : UNMIRRORED_IN_PROSE);
      const fresh = ownedStore.getEpisode(episode.id);
      if (fresh) mirroredRow = fresh;
    } catch {
      // Best-effort: a failed flag write must never fail the episode write.
    }

    // JSONL mirror with the final flag, exactly once. Vault encapsulates the
    // file-backed check; in-memory DBs skip by design.
    try {
      await ownedStore.mirrorEpisodeToJsonl(mirroredRow);
    } catch {
      // Best-effort like the prose mirror: the DB is the source of truth.
    }

    // Hermes-style full-memory workflow: when a prose mirror refused the
    // write for space, tell the model HOW to proceed instead of failing
    // silently — consolidate first, then re-record.
    const guidanceParts: string[] = [];
    if (memorySkipped === "char-limit") {
      guidanceParts.push(
        "MEMORY.md is at its character limit. Consolidate this project's memory with consolidate_agent (pass a concise summary), then record this entry again with update_state.",
      );
    }
    if (userPreferenceSkipped === "char-limit") {
      guidanceParts.push(
        "USER.md is at its character limit. Consolidate user preferences with consolidate_agent (coreFile USER, pass a concise summary), then record this entry again with update_state.",
      );
    }

    return {
      success: true,
      entryId: episode.id,
      type,
      supersedes: opts.supersedes ?? null,
      project: scopedProject,
      userId,
      runId,
      needsConsolidation: status.needsConsolidation,
      rowsSinceConsolidation: status.rowsSinceConsolidation,
      threshold: CONSOLIDATION_TRIGGER_THRESHOLD,
      nearDuplicates: status.nearDuplicates,
      memoryAppended,
      memorySkipped,
      userPreferenceAppended,
      userPreferenceSkipped,
      ...(memorySkipped === "char-limit"
        ? {
            memoryFull: true as const,
          }
        : {}),
      ...(userPreferenceSkipped === "char-limit"
        ? {
            userPreferencesFull: true as const,
          }
        : {}),
      ...(guidanceParts.length > 0 ? { guidance: guidanceParts.join(" ") } : {}),
    };
  } finally {
    if (!opts.store) ownedStore.close();
  }
}
