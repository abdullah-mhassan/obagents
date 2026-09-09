/**
 * Infer drafts from messy pasted text (Memory Kernel v2 Ticket 03).
 *
 * Raw messy notes propose one-or-more typed draft Episodes for confirmation;
 * confirming writes through the normal record path (dedup, prose + USER
 * mirrors, consolidation verdicts). Manual type+summary writes keep working
 * unchanged with zero LLM cost and zero network.
 *
 * Local-first and deterministic: the extractor is a pure string heuristic
 * (no network, no LLM, no filesystem, no DB). Screening runs on both paths:
 * propose screens the raw text (and each draft summary) before returning, and
 * confirm screens the draft summary before delegating to `recordMemoryEntry`
 * (which screens again). A rejection writes nothing — propose never writes by
 * construction, and confirm throws before reaching the store or either prose
 * mirror, leaving the store plus MEMORY.md/USER.md byte-identical.
 */

import {
  MAX_UPDATE_STATE_CHARS,
  MEMORY_ENTRY_TYPES,
  type MemoryEntryType,
} from "../utils/constants.js";
import { assertSafeMemoryContent } from "./consolidation.js";
import {
  recordMemoryEntry,
  type RecordMemoryEntryOptions,
  type RecordMemoryEntryResult,
} from "./entry.js";

export interface MemoryDraft {
  type: MemoryEntryType;
  summary: string;
}

/** Raw-text input cap: messy pastes may exceed the 2KB per-summary cap, but
 * each emitted draft summary still fits MAX_UPDATE_STATE_CHARS. Mirrors the
 * learn_skill protocol allowance (8x) so pastes have headroom without
 * unbounded memory. */
export const MAX_PROPOSE_RAW_CHARS = MAX_UPDATE_STATE_CHARS * 8;

const FIX_RE = /\b(fix|fixed|fixes|fixing|hotfix|hotfixes|patch|patched|patching|repair|repaired|repairing|resolve|resolved|resolving)\b/i;
const BUG_RE =
  /\b(bug|bugs|buggy|crash|crashes|crashed|crashing|error|errors|errored|erroring|fail|failed|failing|failure|failures|broken|breakage|exception|exceptions|stack trace|traceback|null pointer|segfault|regression|flaky|timeout|timed out)\b/i;
const BUILD_RE =
  /\b(build|builds|built|building|compile|compiled|compiling|ci\b|pipeline|pipelines|deploy|deploys|deployed|deploying|docker|github actions|typecheck|tsc|vitest|test suite)\b/i;
const MILESTONE_RE =
  /\b(ship|shipped|shipping|ships|release|released|releasing|releases|launch|launched|launching|deliver|delivered|delivering|completed|complete|finished|done|mvp|milestone|onboard|onboarding|graduat\w*|v\d+\.\d+)\b/i;

function inferType(summary: string): MemoryEntryType {
  const lower = summary.toLowerCase();
  const hasFix = FIX_RE.test(lower);
  const hasBug = BUG_RE.test(lower);
  const hasBuild = BUILD_RE.test(lower);
  // Build-infra fixes (e.g. "fixed the ci pipeline") own the build-fixed type
  // whenever a build signal meets a fix/bug signal; plain runtime fixes fall
  // through to bug-fixed.
  if (hasBuild && (hasFix || hasBug)) return "build-fixed";
  if (hasFix || hasBug) return "bug-fixed";
  if (MILESTONE_RE.test(lower)) return "milestone";
  return "decision";
}

function cleanChunk(chunk: string): string {
  let s = chunk.replace(/\s+/g, " ").trim();
  // Strip leading list markers ("- ", "* ", "1. ", "(a) ") and quotes.
  s = s.replace(/^([-*•>+]\s+|\d+[.)]\s+|\([a-z0-9]+\)\s+)/i, "").trim();
  s = s.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  // Trailing commas/colons/semicolons are split artifacts, not content.
  s = s.replace(/[,;:\s]+$/, "").trim();
  return s;
}

function splitLongSummary(summary: string, type: MemoryEntryType): MemoryDraft[] {
  if (summary.length <= MAX_UPDATE_STATE_CHARS) return [{ type, summary }];
  const words = summary.split(" ").filter((w) => w.length > 0);
  const parts: string[] = [];
  let current = "";
  for (const word of words) {
    const next = current === "" ? word : `${current} ${word}`;
    if (next.length > MAX_UPDATE_STATE_CHARS) {
      if (current !== "") parts.push(current);
      // A single pathological word longer than the cap is hard-truncated.
      current = word.length > MAX_UPDATE_STATE_CHARS ? word.slice(0, MAX_UPDATE_STATE_CHARS) : word;
    } else {
      current = next;
    }
  }
  if (current !== "") parts.push(current);
  return parts.filter((p) => p.length > 0).map((p) => ({ type, summary: p }));
}

/**
 * Pure heuristic: messy text -> 1..n typed drafts. No screening, no I/O, no
 * network — screening lives in `proposeMemoryDrafts` (raw text) and
 * `confirmMemoryDraft` (draft summary) so the two write-guard paths stay
 * explicit. Throws on blank input only.
 */
export function inferDrafts(rawText: string): MemoryDraft[] {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    throw new Error("propose_state requires non-empty raw text. Paste messy notes to draft structured entries from.");
  }
  const lines = rawText.split(/\r?\n+/);
  const rawChunks: string[] = [];
  for (const line of lines) {
    // Sentence/semicolon boundaries first, then "also"/"plus" conjunctions
    // (the ticket example joins two facts with ", also ").
    const sentences = line.split(/[.!?;]+/);
    for (const sentence of sentences) {
      const conjuncts = sentence.split(/\b(?:also|plus)\b/i);
      for (const c of conjuncts) {
        const cleaned = cleanChunk(c);
        if (cleaned.length > 0) rawChunks.push(cleaned);
      }
    }
  }

  const fallback = cleanChunk(rawText);
  const chunks = rawChunks.length > 0 ? rawChunks : fallback.length > 0 ? [fallback] : [];
  if (chunks.length === 0) {
    throw new Error("propose_state requires non-empty raw text. Paste messy notes to draft structured entries from.");
  }

  const drafts: MemoryDraft[] = [];
  for (const chunk of chunks) {
    const type = inferType(chunk);
    for (const d of splitLongSummary(chunk, type)) {
      if (d.summary.length > 0) drafts.push(d);
    }
  }
  if (drafts.length === 0) {
    throw new Error("propose_state requires non-empty raw text. Paste messy notes to draft structured entries from.");
  }

  // Dedupe identical (type + summary) proposals, keep first-seen order.
  const seen = new Set<string>();
  const unique: MemoryDraft[] = [];
  for (const d of drafts) {
    const key = `${d.type}::${d.summary}`;
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(d);
    }
  }
  return unique;
}

/**
 * Propose 1..n typed drafts from raw messy text without writing anything.
 * Screens the raw text (and each derived summary) before returning: a
 * rejection throws and — by construction — leaves the store and both prose
 * files untouched. No network, no filesystem, no DB access.
 */
export function proposeMemoryDrafts(rawText: string): MemoryDraft[] {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    throw new Error("propose_state requires non-empty raw text. Paste messy notes to draft structured entries from.");
  }
  if (rawText.length > MAX_PROPOSE_RAW_CHARS) {
    throw new Error(
      `raw text exceeds the ${MAX_PROPOSE_RAW_CHARS}-character cap. Split the paste into smaller chunks and propose each separately.`,
    );
  }
  assertSafeMemoryContent(rawText, "propose_state raw text");

  const drafts = inferDrafts(rawText);
  for (const d of drafts) {
    if (!MEMORY_ENTRY_TYPES.includes(d.type)) {
      throw new Error(`propose_state produced invalid draft type "${d.type}".`);
    }
    assertSafeMemoryContent(d.summary, "propose_state draft");
  }
  return drafts;
}

function assertValidDraft(draft: MemoryDraft): void {
  if (!draft || typeof draft !== "object") {
    throw new Error("confirm_state requires a draft with `type` and `summary`.");
  }
  if (!MEMORY_ENTRY_TYPES.includes(draft.type)) {
    throw new Error(
      `invalid draft type "${(draft as { type?: unknown }).type}". Must be one of: ${MEMORY_ENTRY_TYPES.join(", ")}.`,
    );
  }
  if (typeof draft.summary !== "string" || draft.summary.length === 0) {
    throw new Error("confirm_state requires a non-empty draft `summary`.");
  }
  if (draft.summary.length > MAX_UPDATE_STATE_CHARS) {
    throw new Error(
      `summary exceeds the ${MAX_UPDATE_STATE_CHARS}-character (~2KB) cap. Keep entries atomic — split into multiple update_state calls.`,
    );
  }
}

/**
 * Confirm one proposed draft: validate, screen, then write through the normal
 * record path so dedup, the MEMORY.md mirror, the USER.md preference
 * auto-extract, and the consolidation verdict all behave exactly like a manual
 * `update_state` write. A rejected draft throws before any write, leaving the
 * store plus MEMORY.md/USER.md byte-identical. No network.
 */
export async function confirmMemoryDraft(
  agentName: string,
  draft: MemoryDraft,
  opts: RecordMemoryEntryOptions = {},
): Promise<RecordMemoryEntryResult> {
  assertValidDraft(draft);
  assertSafeMemoryContent(draft.summary, "confirm_state draft");
  return recordMemoryEntry(agentName, draft.type, draft.summary, opts);
}

export interface ProposeAndRecordResult {
  drafts: MemoryDraft[];
  entries: RecordMemoryEntryResult[];
}

/**
 * Propose drafts from raw messy text and record every one through the normal
 * record path (dedup, mirrors, verdicts). This is the `update_state` raw-text
 * behavior: one paste becomes N confirmed entries without a second round
 * trip. Screening runs on propose (raw + drafts) and on each confirm; the
 * first rejection throws with whatever came before it already recorded —
 * callers needing atomicity should propose first and confirm selectively.
 * No network.
 */
export async function proposeAndRecord(
  agentName: string,
  rawText: string,
  opts: RecordMemoryEntryOptions = {},
): Promise<ProposeAndRecordResult> {
  const drafts = proposeMemoryDrafts(rawText);
  const entries: RecordMemoryEntryResult[] = [];
  for (const draft of drafts) {
    entries.push(await confirmMemoryDraft(agentName, draft, opts));
  }
  return { drafts, entries };
}
