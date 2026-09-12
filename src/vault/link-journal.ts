import { randomUUID } from "node:crypto";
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
 */
export function withLinkGraphLock<T>(fn: () => Promise<T>): Promise<T> {
  return withFileLock(getLinkJournalPath(), fn);
}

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
    options: intent.options ? { ...intent.options } : undefined,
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
        !Array.isArray(record.options)));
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
