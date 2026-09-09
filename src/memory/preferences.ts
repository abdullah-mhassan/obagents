/**
 * Preference auto-extract to Core USER (Memory Kernel v2 Ticket 02).
 *
 * Preference-like entries mirror to the Agent's global user preferences
 * (USER.md, always the agent-root file — never project-scoped) as well as
 * project working memory (MEMORY.md), so style taught once follows the user
 * to every Project. Compiled Core reads already resolve USER.md globally, so
 * the preference is visible from any Project without re-recording.
 *
 * Local-first and deterministic: the classifier is a heuristic over the
 * entry summary (no network, no LLM). Both mirrors stay idempotent
 * (whole-line duplicate check) and char-capped (MEMORY_CHAR_LIMIT) with
 * consolidate-first guidance on overflow. Rejected writes leave prose
 * byte-identical; the episode store remains the source of truth.
 */

import { dirname } from "node:path";
import { fs } from "../utils/fs.js";
import { getCoreFilePath } from "../vault/project.js";
import { MEMORY_CHAR_LIMIT } from "../utils/constants.js";
import { DEFAULT_USER_TEMPLATE } from "../vault/compiler.js";
import { withFileLock } from "../utils/mutex.js";
import type { AppendMemoryResult } from "./prose-memory.js";

/**
 * Conservative preference signal: explicit taste/style verbs. Matches the
 * ticket examples ("prefers tabs", "likes dark mode") while keeping ordinary
 * decisions ("use postgresql for storage") and bug fixes ("fixed the ci
 * pipeline") out of USER.md. Word boundaries keep "likely" from matching
 * "likes", and "dislikes" matches on its own alternative.
 */
const PREFERENCE_RE =
  /\b(prefers?|preferred|preference|likes?|loves?|hates?|dislikes?|favo[u]rites?)\b/i;

/** Decide whether a summary is preference-like (USER.md target) or not. */
export function isPreferenceLike(summary: string): boolean {
  if (typeof summary !== "string" || summary.length === 0) return false;
  return PREFERENCE_RE.test(summary);
}

const PREF_HEADING = "## Preferences";
const PREF_HEADING_RE = /^#{1,6}\s+Preferences\s*$/i;
const ANY_HEADING_RE = /^#{1,6}\s+\S/;

function normalizeNewlines(s: string): string {
  return s.replace(/\r\n/g, "\n");
}

function insertPreferenceBullet(content: string, bullet: string): string {
  const lines = content.split("\n");

  const headingIdx = lines.findIndex((l) => PREF_HEADING_RE.test(l));
  if (headingIdx === -1) {
    const base = content.replace(/\s+$/, "");
    const header = base === "" ? PREF_HEADING : `${base}\n\n${PREF_HEADING}`;
    return `${header}\n\n${bullet}\n`;
  }

  let insertAt = lines.length;
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined && ANY_HEADING_RE.test(line)) {
      insertAt = i;
      break;
    }
  }
  lines.splice(insertAt, 0, bullet);
  return lines.join("\n");
}

/**
 * Mirror a preference-like entry into the agent's global user preferences
 * (USER.md at the agent root). Best-effort and idempotent, mirroring the
 * MEMORY.md prose contract:
 *  - skips when the exact bullet already exists;
 *  - refuses to write when the result would exceed MEMORY_CHAR_LIMIT;
 *  - writes atomically through `fs` (tmp file + rename), so the file is never
 *    left half-written. A refusal leaves the file byte-identical.
 *
 * Always global: USER.md has no project-scoped variant (getCoreFilePath only
 * scopes MEMORY.md), so the preference is visible from every Project.
 */
export async function appendUserPreferenceBullet(
  agent: string,
  type: string,
  summary: string,
): Promise<AppendMemoryResult> {
  const userPath = getCoreFilePath(agent, "USER.md");
  const bullet = `- ${type}: ${summary}`;

  return withFileLock(userPath, async () => {
    let content = DEFAULT_USER_TEMPLATE;
    if (fs.existsSync(userPath)) {
      content = normalizeNewlines(await fs.readFile(userPath, "utf8"));
    }

    // Idempotent: skip only when an ENTIRE line already equals this bullet
    // (same whole-line semantics as the MEMORY.md mirror).
    const trimmedLines = content.split("\n").map((line) => line.trim());
    if (trimmedLines.includes(bullet.trim())) {
      return { appended: false, skipped: "duplicate" };
    }

    const next = insertPreferenceBullet(content, bullet);
    if (next.length > MEMORY_CHAR_LIMIT) {
      return { appended: false, skipped: "char-limit" };
    }

    await fs.mkdir(dirname(userPath), { recursive: true });
    await fs.writeFile(userPath, next, "utf8");
    return { appended: true, skipped: null };
  });
}
