import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { openDatabase, type DatabaseType } from "../../src/memory/db.js";
import { MemoryStore } from "../../src/memory/store.js";
import {
  migrateNow,
  runBackfillBatch,
  isBackfillComplete,
  getBackfillCursor,
  resetBackfillCache,
  BACKFILL_BATCH_SIZE,
  OPPORTUNISTIC_BACKFILL_BATCH_SIZE,
} from "../../src/memory/backfill.js";
import {
  TYPED_SCOPE_BACKFILL_CURSOR_KEY,
  TYPED_SCOPE_BACKFILL_COMPLETE_KEY,
} from "../../src/memory/schema.js";
import { encodeProjectTag, projectHashForScope } from "../../src/memory/project-tag.js";
import { GLOBAL_PROJECT_TAG } from "../../src/utils/constants.js";
import { pruneStaleEpisodes } from "../../src/memory/decay.js";

const AGENT = "backfill-agent";

function metaValue(db: DatabaseType, key: string): string | null {
  const row = db.prepare("SELECT value FROM memory_meta WHERE key = ?").get(key) as {
    value: string;
  } | undefined;
  return row?.value ?? null;
}

describe("typed-scope backfill (ticket 03)", () => {
  let db: DatabaseType;
  let store: MemoryStore;

  beforeEach(() => {
    db = openDatabase({ agentName: AGENT, inMemory: true });
    store = new MemoryStore(AGENT, { db });
  });

  afterEach(() => {
    db.close();
  });

  it("migrates legacy tag rows into entry_type and project_hash through the shared decode path", () => {
    // Pre-v6 shape: legacy INSERT without the new columns lands as NULLs.
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "alpha decision content",
      "decision,/projects/alpha",
    );
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "global milestone content",
      `milestone,${GLOBAL_PROJECT_TAG}`,
    );
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "comma scope content",
      "decision,/data/a,b",
    );
    resetBackfillCache(db);
    expect(isBackfillComplete(db)).toBe(false);

    const result = migrateNow(db);
    expect(result.complete).toBe(true);
    expect(result.updated).toBe(3);

    const rows = db
      .prepare("SELECT content, entry_type, project_hash, tags FROM episodes ORDER BY id ASC")
      .all() as { content: string; entry_type: string | null; project_hash: string | null; tags: string }[];
    expect(rows[0]!.entry_type).toBe("decision");
    expect(rows[0]!.project_hash).toBe(projectHashForScope("/projects/alpha"));
    expect(rows[1]!.project_hash).toBe("__global__");
    // First-comma split keeps comma-bearing scopes intact.
    expect(rows[2]!.entry_type).toBe("decision");
    expect(rows[2]!.project_hash).toBe(projectHashForScope("/data/a,b"));
    expect(metaValue(db, TYPED_SCOPE_BACKFILL_COMPLETE_KEY)).toBe("1");
  });

  it("leaves legacy untagged rows in their final NULL state without blocking completion", () => {
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "untagged legacy note",
      null,
    );
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "typed decision",
      "decision,/projects/alpha",
    );
    resetBackfillCache(db);
    const result = migrateNow(db);
    expect(result.complete).toBe(true);
    const rows = db.prepare("SELECT content, entry_type, project_hash FROM episodes ORDER BY id ASC").all() as {
      content: string;
      entry_type: string | null;
      project_hash: string | null;
    }[];
    // Untagged rows decode to NULLs by design (third state, never the global hash).
    expect(rows[0]!.entry_type).toBeNull();
    expect(rows[0]!.project_hash).toBeNull();
    expect(rows[1]!.entry_type).toBe("decision");
  });

  it("runs in bounded batches ordered by id and resumes from the persisted cursor", () => {
    for (let i = 0; i < 5; i++) {
      db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
        AGENT,
        "memory",
        `batched content ${i}`,
        `decision,/projects/p${i}`,
      );
    }
    resetBackfillCache(db);

    const first = runBackfillBatch(db, { batchSize: 2 });
    expect(first.processed).toBe(2);
    expect(first.updated).toBe(2);
    expect(first.complete).toBe(false);
    expect(getBackfillCursor(db)).toBe(2);
    expect(metaValue(db, TYPED_SCOPE_BACKFILL_CURSOR_KEY)).toBe("2");

    // Simulate interruption + process restart: drop the in-process verdict so
    // the resume rides the persisted cursor, never memory.
    resetBackfillCache(db);
    const second = runBackfillBatch(db, { batchSize: 2 });
    expect(second.processed).toBe(2);
    expect(getBackfillCursor(db)).toBe(4);

    const third = runBackfillBatch(db, { batchSize: 2 });
    expect(third.processed).toBe(1);
    expect(third.complete).toBe(true);
    expect(BACKFILL_BATCH_SIZE).toBe(1000);
  });

  it("previews remaining work with zero mutations under dry-run", () => {
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "dry-run content",
      "decision,/projects/alpha",
    );
    resetBackfillCache(db);
    const cursorBefore = getBackfillCursor(db);
    const preview = runBackfillBatch(db, { batchSize: 100, dryRun: true });
    expect(preview.processed).toBe(0);
    expect(preview.updated).toBe(0);
    expect(preview.remaining).toBe(1);
    expect(preview.complete).toBe(false);
    // Hard Dry-Run Guarantee: no episode writes, no meta writes.
    expect(getBackfillCursor(db)).toBe(cursorBefore);
    expect(metaValue(db, TYPED_SCOPE_BACKFILL_COMPLETE_KEY)).toBe("0");
    const row = db.prepare("SELECT entry_type FROM episodes").get() as { entry_type: string | null };
    expect(row.entry_type).toBeNull();
  });

  it("kicks a bounded batch on every write without breaking the write", () => {
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "legacy kick content",
      "decision,/projects/alpha",
    );
    resetBackfillCache(db);
    expect(isBackfillComplete(db)).toBe(false);
    // A fresh write through the public store seam triggers the opportunistic
    // kick (one small batch), migrating the legacy row alongside the insert.
    const ep = store.addEpisode({
      source: "memory",
      content: "fresh kick content",
      tags: encodeProjectTag("milestone", "/projects/beta"),
    });
    expect(ep.id).toBeGreaterThan(0);
    const legacy = db.prepare("SELECT entry_type FROM episodes WHERE content = ?").get("legacy kick content") as {
      entry_type: string | null;
    };
    expect(legacy.entry_type).toBe("decision");
  });

  it("bounds the opportunistic kick to one small batch per write", () => {
    for (let i = 0; i < 150; i++) {
      db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
        AGENT,
        "memory",
        `legacy backlog ${i}`,
        `decision,/projects/p${i}`,
      );
    }
    resetBackfillCache(db);
    expect(isBackfillComplete(db)).toBe(false);

    // One fresh write triggers exactly one small opportunistic batch — never
    // a full migration inside the write path.
    store.addEpisode({
      source: "memory",
      content: "fresh bounded content",
      tags: encodeProjectTag("milestone", "/projects/fresh"),
    });
    expect(getBackfillCursor(db)).toBe(OPPORTUNISTIC_BACKFILL_BATCH_SIZE);
    expect(isBackfillComplete(db)).toBe(false);
    const remaining = db.prepare(
      "SELECT COUNT(*) AS n FROM episodes WHERE entry_type IS NULL AND tags IS NOT NULL AND tags != ''",
    ).get() as { n: number };
    expect(remaining.n).toBeGreaterThan(0);

    // The explicit driver still completes everything left behind.
    expect(migrateNow(db).complete).toBe(true);
  });

  it("keeps Active Knowledge exact while migration is half-done (search, counts, prune)", async () => {
    const projectA = "/projects/alpha";
    const projectB = "/projects/beta";
    // Fully backfilled reference: every row dual-written, then migrated.
    const refDb = openDatabase({ agentName: AGENT, inMemory: true });
    const refStore = new MemoryStore(AGENT, { db: refDb });
    try {
      refStore.addEpisode({ source: "memory", content: "alpha quokka decision", tags: encodeProjectTag("decision", projectA) });
      refStore.addEpisode({ source: "memory", content: "beta quokka milestone", tags: encodeProjectTag("milestone", projectB) });
      refStore.addEpisode({ source: "memory", content: "global quokka preference", tags: encodeProjectTag("milestone", GLOBAL_PROJECT_TAG) });
      refDb.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(AGENT, "memory", "legacy quokka note", null);
      migrateNow(refDb);

      // Mixed-state twin: identical logical rows, half migrated.
      const mixedDb = openDatabase({ agentName: AGENT, inMemory: true });
      const mixedStore = new MemoryStore(AGENT, { db: mixedDb });
      try {
        mixedStore.addEpisode({ source: "memory", content: "alpha quokka decision", tags: encodeProjectTag("decision", projectA) });
        mixedStore.addEpisode({ source: "memory", content: "beta quokka milestone", tags: encodeProjectTag("milestone", projectB) });
        mixedStore.addEpisode({ source: "memory", content: "global quokka preference", tags: encodeProjectTag("milestone", GLOBAL_PROJECT_TAG) });
        mixedDb.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(AGENT, "memory", "legacy quokka note", null);
        // Un-migrate two rows out-of-band to force mixed state.
        mixedDb.prepare("UPDATE episodes SET entry_type = NULL, project_hash = NULL WHERE content LIKE 'alpha%' OR content LIKE 'beta%'").run();
        resetBackfillCache(mixedDb);
        expect(isBackfillComplete(mixedDb)).toBe(false);
        // Migrate exactly one of the two (partial batch) — still mixed.
        runBackfillBatch(mixedDb, { batchSize: 1 });

        // Search: project A sees its own row (migrated or not), never B's.
        const refA = refStore.search("quokka", { project: projectA, fallbackRecent: true }).map((h) => h.content).sort();
        const mixedA = mixedStore.search("quokka", { project: projectA, fallbackRecent: true }).map((h) => h.content).sort();
        expect(mixedA).toEqual(refA);
        expect(mixedA.some((c) => c.includes("alpha quokka"))).toBe(true);
        expect(mixedA.some((c) => c.includes("beta quokka"))).toBe(false);

        // Counts: per-scope consolidation verdicts agree.
        expect(mixedStore.getConsolidationStatus({ project: projectA }).rowsSinceConsolidation).toBe(
          refStore.getConsolidationStatus({ project: projectA }).rowsSinceConsolidation,
        );
        expect(mixedStore.getConsolidationStatus({ project: projectB }).rowsSinceConsolidation).toBe(
          refStore.getConsolidationStatus({ project: projectB }).rowsSinceConsolidation,
        );

        // Prune preview (dry-run): identical verdicts, zero mutations.
        const refPrune = await pruneStaleEpisodes(AGENT, { db: refDb, dryRun: true });
        const mixedPrune = await pruneStaleEpisodes(AGENT, { db: mixedDb, dryRun: true });
        expect(mixedPrune).toEqual(refPrune);
      } finally {
        mixedDb.close();
      }
    } finally {
      refDb.close();
    }
  });

  it("never leaks unmigrated rows across projects and never strands legacy untagged rows", () => {
    const projectA = "/projects/alpha";
    const projectB = "/projects/beta";
    store.addEpisode({ source: "memory", content: "alpha zebra record", tags: encodeProjectTag("decision", projectA) });
    store.addEpisode({ source: "memory", content: "beta zebra record", tags: encodeProjectTag("decision", projectB) });
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(AGENT, "memory", "legacy zebra note", null);
    // Force everything unmigrated (except the NULL-tag row, already final).
    db.prepare("UPDATE episodes SET entry_type = NULL, project_hash = NULL WHERE tags IS NOT NULL").run();
    resetBackfillCache(db);
    expect(isBackfillComplete(db)).toBe(false);

    const inA = store.search("zebra", { project: projectA, fallbackRecent: true }).map((h) => h.content);
    expect(inA).toContain("alpha zebra record");
    expect(inA).not.toContain("beta zebra record");

    const inB = store.search("zebra", { project: projectB, fallbackRecent: true }).map((h) => h.content);
    expect(inB).toContain("beta zebra record");
    expect(inB).not.toContain("alpha zebra record");

    // Strict Global Scope owns the legacy untagged row; projects do not strand it.
    const globalStatus = store.getConsolidationStatus({});
    const projectStatus = store.getConsolidationStatus({ project: projectA });
    expect(globalStatus.rowsSinceConsolidation).toBeGreaterThanOrEqual(projectStatus.rowsSinceConsolidation);
  });

  it("caches the completion verdict and re-runs idempotently with zero remaining", () => {
    // Behavioral completion probe through the public store seam (no SQL text
    // or trigger internals asserted here per the binding Testing Decision).
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "verdict transition content",
      "decision,/projects/alpha",
    );
    resetBackfillCache(db);
    expect(isBackfillComplete(db)).toBe(false);

    const first = migrateNow(db);
    expect(first.complete).toBe(true);
    expect(first.remaining).toBe(0);

    // Cached verdict: repeated reads agree.
    expect(isBackfillComplete(db)).toBe(true);
    expect(isBackfillComplete(db)).toBe(true);

    // Idempotent re-run reports zero remaining work.
    const second = migrateNow(db);
    expect(second.complete).toBe(true);
    expect(second.remaining).toBe(0);
    expect(second.updated).toBe(0);

    // Empty-batch path reports the probed zero remaining (not hardcoded).
    const empty = runBackfillBatch(db, { batchSize: 100 });
    expect(empty.complete).toBe(true);
    expect(empty.remaining).toBe(0);
    expect(empty.processed).toBe(0);
  });

  it("leaves backfill state untouched under prune --dry-run (hard guarantee)", async () => {
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "dry-run prune content",
      "decision,/projects/alpha",
    );
    resetBackfillCache(db);
    const cursorBefore = getBackfillCursor(db);
    const before = db.prepare("SELECT entry_type FROM episodes WHERE content = ?").get("dry-run prune content") as {
      entry_type: string | null;
    };
    expect(before.entry_type).toBeNull();
    await pruneStaleEpisodes(AGENT, { db, dryRun: true });
    const after = db.prepare("SELECT entry_type FROM episodes WHERE content = ?").get("dry-run prune content") as {
      entry_type: string | null;
    };
    expect(after.entry_type).toBeNull();
    expect(getBackfillCursor(db)).toBe(cursorBefore);
    expect(isBackfillComplete(db)).toBe(false);
  });

  it("migrate-now --dry-run preview mutates neither episodes nor the cursor", () => {
    db.prepare("INSERT INTO episodes (agent_name, source, content, tags) VALUES (?, ?, ?, ?)").run(
      AGENT,
      "memory",
      "migrate preview content",
      "decision,/projects/alpha",
    );
    resetBackfillCache(db);
    const cursorBefore = getBackfillCursor(db);
    const result = migrateNow(db, { dryRun: true });
    expect(result.remaining).toBe(1);
    expect(result.complete).toBe(false);
    expect(getBackfillCursor(db)).toBe(cursorBefore);
    const row = db.prepare("SELECT entry_type FROM episodes WHERE content = ?").get("migrate preview content") as {
      entry_type: string | null;
    };
    expect(row.entry_type).toBeNull();
  });
});
