/**
 * Owns the compound episode-tag format `"<type>,<project>"`.
 *
 * Structured `memory` episodes pack their entry type and project scope into the
 * single `tags` column. This module is the one place that knows that format:
 * it encodes the tag on write and produces the SQL fragment that matches a
 * project's rows on read. Callers never rebuild the comma/`LIKE` shape by hand.
 */

import { GLOBAL_PROJECT_TAG } from "../utils/constants.js";
// One-way dependency (memory → vault): vault/project.ts imports only utils, so
// this edge cannot close a cycle. It lets the tag layer share the exact
// normalization the project-hash layer already uses instead of duplicating it.
import { normalizeProjectPath } from "../vault/project.js";

/**
 * Canonical Project identity for episode tags and scope matches.
 *
 * The `__global__` sentinel is a marker, not a filesystem path, so it passes
 * through untouched; anything else delegates to the project-hash layer's
 * normalization (realpath with resolve-only fallback for dead paths,
 * backslash→slash separator folding, lowercasing on win32). Routing every tag
 * write/read through here means one directory reached via a symlink alias, a
 * different separator style, or platform casing lands in a single memory scope
 * instead of splitting into look-alike but disjoint ones.
 */
export function normalizeScope(project: string): string {
  if (project === GLOBAL_PROJECT_TAG) return project;
  return normalizeProjectPath(project);
}

/**
 * Encode the containment decision "undefined means Global Scope": an omitted
 * project coerces to the `__global__` sentinel (which also owns legacy untagged
 * rows), never a wildcard over all projects. A concrete project passes through
 * VERBATIM — normalization already happens inside the encodeProjectTag /
 * projectMatchClause choke points, so this helper must not double-normalize.
 */
export function toScope(project: string | undefined): string {
  return project ?? GLOBAL_PROJECT_TAG;
}

export function encodeProjectTag(type: string, project: string): string {
  // Normalize at the single write-side choke point so a scope recorded under
  // any spelling of a directory matches reads done under any other.
  return [type, normalizeScope(project)].join(",");
}

/**
 * Escape SQL LIKE wildcards (`%`, `_`, `\`) so a literal path is matched
 * exactly. Without this, a project like `my_project` matches `myXproject`.
 */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface ProjectMatch {
  clause: string;
  params: string[];
}

/**
 * Build the SQL fragment (and its params) that restricts a query to one
 * project's rows against the packed `tags` column. When `project` is undefined
 * the match is a no-op (`{ clause: "", params: [] }`), so callers keep their
 * optional-project behaviour without writing their own conditional.
 *
 * `column` names the table/alias the `tags` column lives on (e.g. `"e"` for the
 * aliased FTS join). Defaults to the bare `tags` column.
 */
export function projectMatchClause(
  project: string | undefined,
  column = "",
  includeNeutral = false,
): ProjectMatch {
  if (!project) return { clause: "", params: [] };
  // Normalize the incoming project FIRST, before any escaping: reads must mirror
  // writes (both go through normalizeScope), or a row recorded under one
  // spelling of a directory would be invisible to a query under another. The
  // undefined no-op above is deliberately untouched — search/tree surfaces rely
  // on it staying a no-op clause.
  const scope = normalizeScope(project);
  const col = column ? `${column}.tags` : "tags";
  const src = column ? `${column}.source` : "source";
  // Escape LIKE wildcards in the project path so `my_project` can never match
  // `myXproject`, and `100%done` can never match `100…done`. Every LIKE must
  // carry ESCAPE '\' or the backslashes are literal characters.
  const escaped = escapeLike(scope);
  const esc = "ESCAPE '\\'";
  const projectCondition = `(${col} = ? OR ${col} LIKE ? ${esc} OR ${col} LIKE ? ${esc} OR ${col} LIKE ? ${esc})`;
  const projectParams = [scope, `${escaped},%`, `%,${escaped}`, `%,${escaped},%`];

  if (includeNeutral) {
    const globalEscaped = escapeLike(GLOBAL_PROJECT_TAG);
    // Neutral rows: skills, consolidations, and global-tagged entries WITHOUT a
    // project tag. A project-tagged consolidation (e.g. "consolidation,/p/beta")
    // must NOT leak into another project's tree, so `source = 'consolidation'`
    // alone is not enough — the neutral-shape tests below are the gate.
    // With ESCAPE '\', a literal backslash is `\\`; `_` remains a wildcard so
    // `'%,_:%'` still catches Windows drive-letter tags like `,C:`.
    const neutralShape = `(${col} NOT LIKE '%,/%' ${esc} AND ${col} NOT LIKE '%,\\\\%' ${esc} AND ${col} NOT LIKE '%,_:%' ${esc})`;
    // Legacy untagged `memory` rows (tags NULL or '') evaluate NULL to false in
    // the neutral-shape test above, which hid them from every consult/tree read
    // even though Global Scope owns them on write surfaces (the strict branch
    // below matches them explicitly). The memory disjunct therefore mirrors
    // that strict NULL/empty inclusion so ownership holds on reads too.
    // Global Scope itself owns every row WITHOUT a concrete project tag,
    // regardless of source: when the requested scope is the sentinel, rows
    // with no project path in their tags (neutral shape, NULL, or empty —
    // e.g. untagged consolidations, tool-call/action rows, freeform-tagged
    // episodes) belong to it. Project-tagged rows carry `/`, `\`, or a
    // drive-letter `:` and stay hidden, so cross-project disclosure is still
    // closed while undefined-scope reads show Global Scope only.
    const unownedShape =
      scope === GLOBAL_PROJECT_TAG
        ? ` OR (${neutralShape} OR ${col} IS NULL OR ${col} = '')`
        : "";
    return {
      clause: `AND (((${src} = 'skill' OR ${src} = 'consolidation') AND ${neutralShape}) OR ${col} LIKE '%,${globalEscaped}' ${esc} OR ${col} = '${GLOBAL_PROJECT_TAG}' OR (${src} = 'memory' AND (${neutralShape} OR ${col} IS NULL OR ${col} = '')) OR ${projectCondition}${unownedShape})`,
      params: projectParams,
    };
  }

  // Scope Containment: the Global Scope sentinel never matches by tag shape
  // alone — it owns every row without a concrete project tag, including legacy
  // rows whose tags are NULL or empty. That keeps pre-upgrade entries archivable
  // and countable instead of stranded as permanent active noise. The search and
  // tree surfaces (includeNeutral) keep their own neutral-shape semantics; this
  // strict branch is the one the scoped counters and archival marker rely on.
  // The sentinel survives normalization untouched, so this check stays exact.
  if (scope === GLOBAL_PROJECT_TAG) {
    return {
      clause: `AND (${col} IS NULL OR ${col} = '' OR ${col} = '${GLOBAL_PROJECT_TAG}' OR ${col} LIKE '%,${escapeLike(GLOBAL_PROJECT_TAG)}' ${esc})`,
      params: [],
    };
  }
  return {
    clause: `AND ${projectCondition}`,
    params: projectParams,
  };
}
