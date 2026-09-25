import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { openDatabase, getDbPath } from "../../src/memory/db.js";
import * as dbModule from "../../src/memory/db.js";
import { addEpisode } from "../../src/memory/fts.js";
import { rebuildDbFromJsonl, rebuildJsonlFromDb } from "../../src/memory/rebuild.js";
import { isCorruptOrMissingStoreError } from "../../src/memory/schema.js";

function sqliteError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("rebuild narrow-catch: transient failures never destroy live Episodes", () => {
  let tmpDir: string;
  const agentName = "rebuild-fidelity";

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "obagents-rebuild-fid-"));
    overrideVaultRoot(tmpDir);
    await createAgent(agentName);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    overrideVaultRoot(null);
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  async function seedLiveDbWithMirror(contents: string[]): Promise<string> {
    const dbPath = getDbPath(agentName);
    const db = openDatabase({ agentName, path: dbPath });
    try {
      for (const content of contents) {
        addEpisode(db, { agentName, source: "memory", content });
      }
      await rebuildJsonlFromDb(agentName, { db });
    } finally {
      db.close();
    }
    return dbPath;
  }

  function liveContents(dbPath: string): string[] {
    const db = openDatabase({ agentName, path: dbPath });
    try {
      return (db.prepare("SELECT content FROM episodes ORDER BY id ASC").all() as { content: string }[]).map(
        (r) => r.content,
      );
    } finally {
      db.close();
    }
  }

  it("classifies corrupt-or-missing shapes as recoverable and transient shapes as fatal", () => {
    expect(isCorruptOrMissingStoreError(sqliteError("database disk image is malformed", "SQLITE_CORRUPT"))).toBe(true);
    expect(isCorruptOrMissingStoreError(sqliteError("file is not a database", "SQLITE_NOTADB"))).toBe(true);
    expect(isCorruptOrMissingStoreError(sqliteError("no such table: episodes", "SQLITE_ERROR"))).toBe(true);
    expect(isCorruptOrMissingStoreError(sqliteError("no such table: episodes_fts", "SQLITE_ERROR"))).toBe(true);
    expect(isCorruptOrMissingStoreError(sqliteError("database is locked", "SQLITE_BUSY"))).toBe(false);
    expect(isCorruptOrMissingStoreError(sqliteError("database table is locked", "SQLITE_LOCKED"))).toBe(false);
    expect(isCorruptOrMissingStoreError(sqliteError("disk I/O error", "SQLITE_IOERR"))).toBe(false);
    expect(isCorruptOrMissingStoreError(sqliteError("database is full", "SQLITE_FULL"))).toBe(false);
    expect(isCorruptOrMissingStoreError(sqliteError("readonly database", "SQLITE_READONLY"))).toBe(false);
  });

  it("rethrows a transient lock during the parity guard and leaves live Episodes intact", async () => {
    const dbPath = await seedLiveDbWithMirror(["live one", "live two"]);
    // Wrap the real implementation, throwing only for the parity-guard open.
    const realOpen = dbModule.openDatabase;
    const throwing = vi.spyOn(dbModule, "openDatabase").mockImplementation((opts) => {
      if ((opts as { readonly?: boolean }).readonly) {
        throw sqliteError("database is locked", "SQLITE_BUSY");
      }
      return realOpen(opts);
    });
    try {
      expect(() => rebuildDbFromJsonl(agentName, { dbPath })).toThrow(/database is locked/);
    } finally {
      throwing.mockRestore();
    }
    expect(liveContents(dbPath)).toEqual(["live one", "live two"]);
  });

  it("rethrows transient failures even with --force (force never bypasses the guard)", async () => {
    const dbPath = await seedLiveDbWithMirror(["live one"]);
    const realOpen = dbModule.openDatabase;
    const throwing = vi.spyOn(dbModule, "openDatabase").mockImplementation((opts) => {
      if ((opts as { readonly?: boolean }).readonly) {
        throw sqliteError("database table is locked", "SQLITE_LOCKED");
      }
      return realOpen(opts);
    });
    try {
      expect(() => rebuildDbFromJsonl(agentName, { dbPath, force: true })).toThrow(/locked/);
    } finally {
      throwing.mockRestore();
    }
    expect(liveContents(dbPath)).toEqual(["live one"]);
  });

  it("treats a genuinely corrupt live store as empty and restores the mirror", async () => {
    const dbPath = await seedLiveDbWithMirror(["mirror one", "mirror two"]);
    const realOpen = dbModule.openDatabase;
    const throwing = vi.spyOn(dbModule, "openDatabase").mockImplementation((opts) => {
      if ((opts as { readonly?: boolean }).readonly) {
        throw sqliteError("database disk image is malformed", "SQLITE_CORRUPT");
      }
      return realOpen(opts);
    });
    try {
      // Mirror is in sync with the live store, so no force is needed once the
      // corrupt store is (correctly) treated as empty.
      expect(rebuildDbFromJsonl(agentName, { dbPath })).toBe(2);
    } finally {
      throwing.mockRestore();
    }
    expect(liveContents(dbPath)).toEqual(["mirror one", "mirror two"]);
  });

  it("recovers end to end when the live episodes table is missing", async () => {
    const dbPath = await seedLiveDbWithMirror(["mirror one"]);
    const db = openDatabase({ agentName, path: dbPath });
    try {
      db.exec("DROP TABLE episodes");
    } finally {
      db.close();
    }
    // The missing-table guard failure is corrupt-or-missing: rebuild restores
    // the mirror instead of throwing.
    expect(rebuildDbFromJsonl(agentName, { dbPath })).toBe(1);
    expect(liveContents(dbPath)).toEqual(["mirror one"]);
  });

  it("schema open rethrows transient FTS probe failures instead of rebuilding over them", async () => {
    // Unit-level transient: a proxy DB whose FTS shadow probe throws
    // SQLITE_BUSY. The open must surface the lock loudly instead of
    // swallowing the probe and rebuilding over a healthy store.
    const { executeSchema } = await import("../../src/memory/schema.js");
    const real = openDatabase({ agentName: "seam-agent", inMemory: true });
    try {
      addEpisode(real, { agentName: "seam-agent", source: "memory", content: "live one" });
      const proxied = new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              if (typeof sql === "string" && sql.includes("episodes_fts_docsize")) {
                throw sqliteError("database is locked", "SQLITE_BUSY");
              }
              return (target as unknown as { prepare: (s: string) => unknown }).prepare(sql);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      expect(() => executeSchema(proxied as never)).toThrow(/locked/i);
      // The live store is untouched by the failed open.
      expect((real.prepare("SELECT COUNT(*) AS n FROM episodes").get() as { n: number }).n).toBe(1);
    } finally {
      real.close();
    }
  });

  it("classifies extended corruption codes and null throws without masking", () => {
    // SQLITE_CORRUPT_VTAB and other extended codes must recover, not rethrow.
    expect(isCorruptOrMissingStoreError(sqliteError("database disk image is malformed", "SQLITE_CORRUPT_VTAB"))).toBe(
      true,
    );
    expect(isCorruptOrMissingStoreError(sqliteError("database disk image is malformed", "SQLITE_CORRUPT_SEQUENCE"))).toBe(
      true,
    );
    // A VTAB corruption surfacing without a code still recovers via message.
    expect(isCorruptOrMissingStoreError(new Error("database disk image is malformed"))).toBe(true);
    // Non-SQLite wrapper codes fall through to message patterns.
    expect(isCorruptOrMissingStoreError(sqliteError("no such table: episodes", "WRAPPED"))).toBe(true);
    // Null/undefined throws never mask as a secondary TypeError.
    expect(isCorruptOrMissingStoreError(null)).toBe(false);
    expect(isCorruptOrMissingStoreError(undefined)).toBe(false);
  });

  it("moves a file-level corrupt store aside so the writable recreate succeeds", async () => {
    const dbPath = await seedLiveDbWithMirror(["mirror one"]);
    const { writeFileSync } = await import("node:fs");
    // Real file-level corruption: garbage header, not a missing table.
    writeFileSync(dbPath, "this is not a sqlite database at all", "utf8");
    expect(rebuildDbFromJsonl(agentName, { dbPath })).toBe(1);
    expect(liveContents(dbPath)).toEqual(["mirror one"]);
  });
});
