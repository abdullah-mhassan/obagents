import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCrossProcessLock, isLockStale } from "../../src/utils/mutex.js";
function acquireAndWrite(lockPath: string, value: number): Promise<number> {
  // Simulate a read-modify-write that is NOT atomic: read, await, then write.
  // Only the cross-process lock prevents lost updates here.
  return withCrossProcessLock(lockPath, async () => {
    const counterPath = join(lockPath, "..", "counter.txt");
    const current = Number(readFileSync(counterPath, "utf8") || "0");
    await new Promise((r) => setTimeout(r, 5));
    const next = current + value;
    writeFileSync(counterPath, String(next), "utf8");
    return next;
  });
}

describe("withCrossProcessLock", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "obagents-mutex-test-"));
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("strictly serializes N concurrent acquisitions with zero interleaving", async () => {
    const lockPath = join(tmpDir, "data.lock");
    writeFileSync(join(tmpDir, "counter.txt"), "0", "utf8");

    const size = 20;
    // Launch N concurrent read-modify-write cycles against the same lock.
    const results = await Promise.all(
      Array.from({ length: size }, () => acquireAndWrite(lockPath, 1)),
    );

    // Every write observed a distinct counter value (no lost updates); the
    // order is arbitrary because contention order among concurrent waiters is
    // not deterministic, but the SET of observed values must be 1..size.
    expect([...results].sort((a, b) => a - b)).toEqual(
      Array.from({ length: size }, (_, i) => i + 1),
    );
    // Final persisted counter reflects all N increments, i.e. zero interleaving.
    expect(readFileSync(join(tmpDir, "counter.txt"), "utf8")).toBe(String(size));
  });

  it("does not reclaim a fresh unparseable lockfile, but reclaims an old one", async () => {
    // The historic race: a lock path is briefly visible EMPTY between creation
    // and the pid/ts content write. A fresh unparseable file must be treated
    // as a busy holder, not stale, or two processes can hold the lock at once.
    const freshEmpty = join(tmpDir, "fresh-empty.lock");
    writeFileSync(freshEmpty, "", "utf8");
    expect(await isLockStale(freshEmpty)).toBe(false);

    // A crashed holder's empty lockfile is reclaimable once it ages past the
    // unparseable threshold (10 minutes).
    const oldEmpty = join(tmpDir, "old-empty.lock");
    writeFileSync(oldEmpty, "", "utf8");
    const { utimes } = await import("node:fs/promises");
    const oldTs = new Date(Date.now() - 11 * 60_000);
    await utimes(oldEmpty, oldTs, oldTs);
    expect(await isLockStale(oldEmpty)).toBe(true);
  });

  it("reclaims a stale lock whose recorded pid is dead", async () => {
    const lockPath = join(tmpDir, "data.lock");
    // content references a (practically) nonexistent pid: max int32
    writeFileSync(lockPath, "pid:2147483647\nts:0\n", "utf8");
    expect(existsSync(lockPath)).toBe(true);

    const value = await withCrossProcessLock(lockPath, async () => 42);

    expect(value).toBe(42);
    // Lock was released after acquisition; no lockfile remains.
    expect(existsSync(lockPath)).toBe(false);
  });

  it("never reclaims a lock whose recorded pid is alive, regardless of age", async () => {
    const lockPath = join(tmpDir, "data.lock");
    // Our own live pid with an old timestamp: a live holder must never be
    // reclaimed, or two processes would hold the lock at once.
    const oldTs = Date.now() - 40_000;
    writeFileSync(lockPath, `pid:${process.pid}\nts:${oldTs}\n`, "utf8");
    expect(await isLockStale(lockPath)).toBe(false);

    // Clean up so the next test's temp dir can be removed.
    await import("node:fs/promises").then((fsp) => fsp.unlink(lockPath));
  });

  it("cleans up the lockfile when the body throws", async () => {
    const lockPath = join(tmpDir, "data.lock");
    await expect(
      withCrossProcessLock(lockPath, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // Lock released in finally even on error.
    expect(existsSync(lockPath)).toBe(false);

    // And the lock can be re-acquired afterwards.
    await expect(withCrossProcessLock(lockPath, async () => "ok")).resolves.toBe("ok");
    expect(existsSync(lockPath)).toBe(false);
  });

  it("leaves no lockfile behind after all acquisitions complete", async () => {
    const lockPath = join(tmpDir, "data.lock");
    writeFileSync(join(tmpDir, "counter.txt"), "0", "utf8");

    await Promise.all(
      Array.from({ length: 10 }, () => acquireAndWrite(lockPath, 1)),
    );

    expect(existsSync(lockPath)).toBe(false);
  });

  it("serializes writers across separate OS processes with zero lost updates", async () => {
    // Genuine cross-process contention: N child node processes perform
    // read-modify-write increments against the same lockfile. In-process
    // promise chains cannot serialize these — only the lockfile can.
    const { spawn } = await import("node:child_process");
    const { fileURLToPath, pathToFileURL } = await import("node:url");
    const { writeFile } = await import("node:fs/promises");

    const lockPath = join(tmpDir, "data.lock");
    const counterPath = join(tmpDir, "counter.txt");
    writeFileSync(counterPath, "0", "utf8");

    const harnessDir = join(tmpDir, ".test-harness");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(harnessDir, { recursive: true });
    const hooksPath = join(harnessDir, "ts-hooks.mjs");
    const registerPath = join(harnessDir, "ts-register.mjs");
    const childPath = join(harnessDir, "mutex-child.mjs");
    await writeFile(
      hooksPath,
      `import { existsSync } from "node:fs";\n` +
        `import { fileURLToPath } from "node:url";\n` +
        `export async function resolve(specifier, context, next) {\n` +
        `  try { return await next(specifier, context); }\n` +
        `  catch (err) {\n` +
        `    if (specifier.endsWith(".js") && context.parentURL?.startsWith("file:")) {\n` +
        `      const resolved = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);\n` +
        `      try { if (existsSync(fileURLToPath(resolved))) return { url: resolved.href, shortCircuit: true }; }\n` +
        `      catch { }\n` +
        `    }\n` +
        `    throw err;\n` +
        `  }\n` +
        `}\n`,
      "utf8",
    );
    await writeFile(
      registerPath,
      `import { register } from "node:module";\nregister("./ts-hooks.mjs", import.meta.url);\n`,
      "utf8",
    );
    const testDir = join(fileURLToPath(import.meta.url), "..");
    const mutexUrl = pathToFileURL(join(testDir, "../../src/utils/mutex.ts")).href;
    await writeFile(
      childPath,
      `import { withCrossProcessLock } from ${JSON.stringify(mutexUrl)};\n` +
        `import { readFileSync, writeFileSync } from "node:fs";\n` +
        `const [lockPath, counterPath, increments] = process.argv.slice(2);\n` +
        `for (let i = 0; i < Number(increments); i++) {\n` +
        `  await withCrossProcessLock(lockPath, async () => {\n` +
        `    const current = Number(readFileSync(counterPath, "utf8") || "0");\n` +
        `    await new Promise((r) => setTimeout(r, 2));\n` +
        `    writeFileSync(counterPath, String(current + 1), "utf8");\n` +
        `  });\n` +
        `}\n`,
      "utf8",
    );

    const runChild = (): Promise<{ code: number; stderr: string }> =>
      new Promise((done) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            "--import",
            registerPath,
            childPath,
            lockPath,
            counterPath,
            "5",
          ],
          { env: { ...process.env } },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("close", (code) => done({ code: code ?? -1, stderr }));
        child.on("error", (err) => done({ code: -1, stderr: String(err) }));
      });

    const workers = 4;
    const results = await Promise.all(
      Array.from({ length: workers }, () => runChild()),
    );
    for (const result of results) {
      expect(`${result.code} ${result.stderr}`).toBe("0 ");
    }

    // 4 processes x 5 increments with no lost update and no lockfile left.
    expect(readFileSync(counterPath, "utf8")).toBe(String(workers * 5));
    expect(existsSync(lockPath)).toBe(false);
  }, 60_000);
});