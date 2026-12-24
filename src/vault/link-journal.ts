import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { fs, writeJsonAtomic } from "../utils/fs.js";
import { getVaultRoot } from "../utils/paths.js";
import { withFileLock } from "../utils/mutex.js";
import { CorruptStoreError } from "../utils/errors.js";

export type LinkIntentAction = "link" | "unlink";

export interface LinkIntentOptions {
  replace?: boolean;
  keepProject?: boolean;
  /** The agent that re-applied targets will serve as the new active agent (unlink fallback). */
  activeAgent?: string;
  /**
   * Roster extension consent (MCP `link_agent` only): extending a non-empty
   * roster requires `extendRoster: true`. Persisted with the intent so a
   * crash between intent write and commit replays with the guard enforced —
   * never a silent roster extension.
   */
  guardRoster?: { extendRoster?: boolean; wasMember?: boolean };
}

export interface LinkIntent {
  version: 1;
  opId: string;
  pid: number;
  startedAt: string;
  agentName: string;
  /** Normalized project path, exactly as the Link Graph keys it. */
  projectDir: string;
  targets: string[];
  action: LinkIntentAction;
  options?: LinkIntentOptions;
}

export type NewLinkIntent = Pick<
  LinkIntent,
  "agentName" | "projectDir" | "targets" | "action"
> & {
  options?: LinkIntentOptions;
};

const JOURNAL_FILE = ".linkgraph-journal.json";

export function getLinkJournalPath(): string {
  return join(getVaultRoot(), JOURNAL_FILE);
}

/**
 * Serializes whole Link Graph operations across OS processes and concurrent
 * callers inside one process. The lock domain is the journal path itself, so
 * the intent record and the three metadata stores it covers are always
 * mutated under one operation-level lock — never under three separate
 * per-store locks alone.
 *
 * Per-store locks are still taken inside (nested, distinct keys); lock order
 * is always operation-lock first, so nesting cannot deadlock. Never nest one
 * `withLinkGraphLock` inside another: use the `*Locked` variants instead.
 *
 * Dry-run previews intentionally skip this lock (see the torn-read note on
 * `TORN_READ_NOTE`): previews stay contention-free and side-effect-free, but
 * a concurrent link/unlink mid-preview may tear the read. Callers needing a
 * consistent preview must take the lock themselves.
 */
const lockStorage = new AsyncLocalStorage<boolean>();
export function withLinkGraphLock<T>(fn: () => Promise<T>): Promise<T> {
  if (isLinkGraphLockHeld()) {
    throw new Error("withLinkGraphLock must not be nested. Use the *Locked variant instead.");
  }
  // AsyncLocal scope starts INSIDE the file lock (after acquisition), so
  // only code actually holding the lock observes a held lock. An accidental
  // unlocked caller running concurrently with a holder still observes false.
  return withFileLock(getLinkJournalPath(), () => lockStorage.run(true, fn));
}

/**
 * True while the current async execution holds the Link Graph operation
 * lock. `updateLinkStateLocked` (and every other `*Locked` core) asserts
 * this, so future callers cannot accidentally bypass the operation lock and
 * reopen the metadata race.
 */
export function isLinkGraphLockHeld(): boolean {
  return lockStorage.getStore() === true;
}

/**
 * The one documented torn-read tradeoff for dry-run previews (ticket 02):
 * dry-run reads skip the operation lock to stay contention-free and
 * side-effect-free (Hard Dry-Run Guarantee), so a link/unlink landing
 * mid-preview may produce a torn (partially old, partially new) preview.
 * The preview never mutates; callers needing a consistent snapshot should
 * hold `withLinkGraphLock` around the read.
 */
export const TORN_READ_NOTE =
  "Dry-run previews skip the Link Graph operation lock: they never mutate, " +
  "but a concurrent link/unlink may tear the read. Hold withLinkGraphLock " +
  "around the preview when consistency matters.";

/**
 * Records the intent of an `updateLinkState` operation BEFORE its first store
 * write. A crash (SIGKILL, ENOSPC, power loss) between store writes always
 * leaves this record behind, so the next operation or `obagents doctor`
 * can roll the interrupted operation forward. Must be called under
 * `withLinkGraphLock`; tests plant intents directly to simulate a crash.
 */
export async function writeLinkIntent(intent: NewLinkIntent): Promise<LinkIntent> {
  const record: LinkIntent = {
    version: 1,
    opId: randomUUID(),
    pid: process.pid,
    startedAt: new Date().toISOString(),
    agentName: intent.agentName,
    projectDir: intent.projectDir,
    targets: [...intent.targets],
    action: intent.action,
    options: intent.options
      ? {
          ...intent.options,
          guardRoster: intent.options.guardRoster ? { ...intent.options.guardRoster } : undefined,
        }
      : undefined,
  };
  await writeJsonAtomic(getLinkJournalPath(), record);
  return record;
}

function parseLinkIntent(path: string, parsed: unknown): LinkIntent {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CorruptStoreError("link intent journal", path);
  }
  const record = parsed as Record<string, unknown>;
  const valid =
    record.version === 1 &&
    typeof record.opId === "string" &&
    typeof record.pid === "number" &&
    typeof record.startedAt === "string" &&
    typeof record.agentName === "string" &&
    typeof record.projectDir === "string" &&
    Array.isArray(record.targets) &&
    (record.targets as unknown[]).every((t) => typeof t === "string") &&
    (record.action === "link" || record.action === "unlink") &&
    (record.options === undefined ||
      (typeof record.options === "object" &&
        record.options !== null &&
        !Array.isArray(record.options) &&
        ((record.options as Record<string, unknown>).guardRoster === undefined ||
          (typeof (record.options as Record<string, unknown>).guardRoster === "object" &&
            (record.options as Record<string, unknown>).guardRoster !== null &&
            !Array.isArray((record.options as Record<string, unknown>).guardRoster)))));
  if (!valid) {
    throw new CorruptStoreError("link intent journal", path);
  }
  return {
    version: 1,
    opId: record.opId as string,
    pid: record.pid as number,
    startedAt: record.startedAt as string,
    agentName: record.agentName as string,
    projectDir: record.projectDir as string,
    targets: [...(record.targets as string[])],
    action: record.action as LinkIntentAction,
    options: record.options
      ? { ...(record.options as LinkIntentOptions) }
      : undefined,
  };
}

/**
 * Reads the pending intent, or null when no operation was interrupted.
 * Throws `CorruptStoreError` when the journal exists but does not parse —
 * callers must back it aside, never overwrite it blindly.
 */
export async function readLinkIntent(): Promise<LinkIntent | null> {
  const path = getLinkJournalPath();
  if (!fs.existsSync(path)) {
    return null;
  }
  const raw = await fs.readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CorruptStoreError("link intent journal", path);
  }
  return parseLinkIntent(path, parsed);
}

/** Clears the intent after the last store write (or a complete rollback). */
export async function clearLinkIntent(): Promise<void> {
  await fs.rm(getLinkJournalPath(), { force: true });
}
