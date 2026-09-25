import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/memory/db.js";
import {
  isBackfillComplete,
  resetBackfillCache,
  runBackfillBatch,
} from "../../src/memory/backfill.js";

describe("backfill completion cache", () => {
  it("invalidates a cached complete verdict on out-of-band writes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "obagents-bfcache-"));
    const dbPath = join(dir, "state.db");
    const a = openDatabase({ agentName: "cache-agent", path: dbPath });
    const b = openDatabase({ agentName: "cache-agent", path: dbPath });
    try {
      // Empty store probes complete and caches the verdict on handle A.
      expect(isBackfillComplete(a)).toBe(true);

      // A second handle (another process, an older binary, direct SQL)
      // writes a legacy row with NULL typed-scope columns behind A's back.
      b.exec(
        "INSERT INTO episodes (agent_name, source, content, tags) VALUES ('cache-agent', 'memory', 'out of band', 'memory,/tmp/proj')",
      );

      // A permanently cached `true` would strand this row behind the
      // pure-hash fast path; data_version invalidation re-probes instead.
      expect(isBackfillComplete(a)).toBe(false);
    } finally {
      a.close();
      b.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reuses the cached verdict while nothing is written", async () => {
    const dir = await mkdtemp(join(tmpdir(), "obagents-bfcache-"));
    const dbPath = join(dir, "state.db");
    const a = openDatabase({ agentName: "cache-agent", path: dbPath });
    try {
      expect(isBackfillComplete(a)).toBe(true);
      // Steady state: no writes, so the cached verdict holds without
      // re-probing (no behavioral assertion possible here beyond stability).
      expect(isBackfillComplete(a)).toBe(true);
      resetBackfillCache(a);
      expect(isBackfillComplete(a)).toBe(true);
    } finally {
      a.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("backfill unknown remainder", () => {
  it("reports incomplete with unknown remainder instead of false-complete on query failure", () => {
    const db = openDatabase({ agentName: "broken-agent", inMemory: true });
    try {
      db.exec("DROP TABLE episodes");

      const preview = runBackfillBatch(db, { dryRun: true });
      expect(preview.complete).toBe(false);
      expect(preview.remaining).toBe(-1);

      const attempt = runBackfillBatch(db, {});
      expect(attempt.complete).toBe(false);
      expect(attempt.remaining).toBe(-1);
    } finally {
      db.close();
    }
  });
});
