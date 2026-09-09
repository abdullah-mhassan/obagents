/**
 * User / run scoping for Episodes (Memory Kernel v2 Ticket 01).
 *
 * Scope Containment extends per dimension: an operation scoped to S touches
 * only rows in S. Omitted user means local owner, omitted run means durable,
 * omitted project means Global Scope — never a wildcard.
 *
 * Physical storage is nullable columns (`user_id`, `run_id`, `metadata`):
 * NULL means local owner / durable. Logical filters therefore never widen to
 * "everything": omitted maps to `IS NULL`, provided maps to `= ?`.
 */

/**
 * Bundled scope triple. Project, user, and run travel together through the
 * memory seams instead of as three loose parameters (one object per call
 * site, never a wildcard in any dimension): omitted project means Global
 * Scope, omitted user means local owner, omitted run means durable.
 */
export interface MemoryScope {
  project?: string;
  userId?: string | null;
  runId?: string | null;
}

/** Shared blank-to-NULL coercion for the user/run scope dimensions. */
function normalizeScopeDim(value?: string | null): string | null {
  if (value == null) return null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/** Local-owner / durable coercion: undefined, null, or blank becomes NULL. */
export function normalizeUserId(userId?: string | null): string | null {
  return normalizeScopeDim(userId);
}

/** Durable coercion: undefined, null, or blank becomes NULL (durable). */
export function normalizeRunId(runId?: string | null): string | null {
  return normalizeScopeDim(runId);
}

/**
 * Freeform metadata coercion. Objects become JSON text; blank strings become
 * NULL so legacy "no metadata" stays uniform. Stored as TEXT, returned as-is.
 */
export function normalizeMetadata(
  metadata?: string | Record<string, unknown> | null,
): string | null {
  if (metadata == null) return null;
  if (typeof metadata === "string") {
    return metadata.length === 0 ? null : metadata;
  }
  try {
    return JSON.stringify(metadata);
  } catch {
    return null;
  }
}

export interface ScopeMatch {
  clause: string;
  params: string[];
}

/**
 * Shared single-dimension matcher: omitted (null/undefined/blank) means the
 * NULL-owned rows (local owner / durable), never a wildcard.
 */
function dimMatchClause(
  value: string | null | undefined,
  column: string,
): ScopeMatch {
  const normalized = normalizeScopeDim(value);
  if (normalized == null) {
    return { clause: `AND ${column} IS NULL`, params: [] };
  }
  return { clause: `AND ${column} = ?`, params: [normalized] };
}

/**
 * Build the SQL fragment restricting a query to one user's rows.
 * Omitted (null/undefined/blank) means local owner (`IS NULL`), never wildcard.
 * `column` is the fully-qualified column (e.g. `"e"."user_id"` or `"user_id"`).
 */
export function userMatchClause(
  userId: string | null | undefined,
  column = "user_id",
): ScopeMatch {
  return dimMatchClause(userId, column);
}

/**
 * Build the SQL fragment restricting a query to one run's rows.
 * Omitted means durable (`IS NULL`), never wildcard.
 */
export function runMatchClause(
  runId: string | null | undefined,
  column = "run_id",
): ScopeMatch {
  return dimMatchClause(runId, column);
}

/**
 * Combined user+run filter from one bundled scope. Both dimensions are always
 * restrictive: omitted user is local owner, omitted run is durable.
 */
export function scopeMatchClauses(
  scope: MemoryScope = {},
  columnPrefix = "",
): ScopeMatch {
  const userCol = columnPrefix ? `${columnPrefix}.user_id` : "user_id";
  const runCol = columnPrefix ? `${columnPrefix}.run_id` : "run_id";
  const user = userMatchClause(scope.userId, userCol);
  const run = runMatchClause(scope.runId, runCol);
  return {
    clause: `${user.clause} ${run.clause}`,
    params: [...user.params, ...run.params],
  };
}
