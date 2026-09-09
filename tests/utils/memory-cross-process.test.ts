import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { overrideVaultRoot, getAgentDir } from "../../src/utils/paths.js";
import { useNodeFileSystem } from "../../src/utils/fs.js";
import { appendMemoryBullet } from "../../src/memory/prose-memory.js";

// ---------------------------------------------------------------------------
// Cross-process locking for working-memory rewrites (prose mirror).
//
// The in-process `withLock` chain only serializes callers INSIDE one process.
// Two OS processes — e.g. a gateway and a CLI — each have their own chain, so
// without a cross-process lockfile around the MEMORY.md read-modify-write
// cycle they interleave: each reads the file before the other's rename lands
// and its wholesale overwrite erases the other's bullet.
//
// This suite pins the fix with real contention: N spawned helper processes
// (plus this process) all call the REAL appendMemoryBullet against one
// agent-root MEMORY.md at the same instant, released by a filesystem go
// signal. Every bullet must survive, and the lockfile must be gone when the
// dust settles. The helpers run via node's built-in TypeScript stripping with
// a tiny resolve hook (see cross-process-fixtures/) so they exercise the
// production code path, not a re-implementation.
// ---------------------------------------------------------------------------

const AGENT = "cross-proc-writer";
const HELPER_COUNT = 4;
const CHILD_SCRIPT = fileURLToPath(
  new URL("./cross-process-fixtures/append-bullet-child.mjs", import.meta.url),
);

interface HelperHandle {
  pid: number | undefined;
  exitCode: Promise<number>;
  stdout: string;
  stderr: string;
}

function spawnHelper(
  tmpRoot: string,
  index: number,
  goMarkerPath: string,
  summary: string,
): HelperHandle {
  const readyMarkerPath = join(tmpRoot, `helper-${index}.ready`);
  const child = spawn(
    process.execPath,
    [
      // Explicit for clarity; strip-types is default-on in current Node but
      // the flag keeps the harness honest on older supported engines.
      "--experimental-strip-types",
      CHILD_SCRIPT,
      AGENT,
      readyMarkerPath,
      goMarkerPath,
      "decision",
      summary,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, OBAGENTS_VAULT_DIR: tmpRoot },
    },
  );

  const handle: HelperHandle = { pid: child.pid, exitCode: Promise.resolve(-1), stdout: "", stderr: "" };
  child.stdout.on("data", (d) => (handle.stdout += String(d)));
  child.stderr.on("data", (d) => (handle.stderr += String(d)));
  handle.exitCode = new Promise<number>((resolve, reject) => {
    child.on("exit", (code) => resolve(code ?? -1));
    child.on("error", reject);
  });
  return handle;
}

async function waitForFile(path: string, deadlineMs: number): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!existsSync(path)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${deadlineMs}ms waiting for ${path}`);
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("appendMemoryBullet across processes", () => {
  let tmpRoot: string;

  beforeEach(() => {
    useNodeFileSystem();
    tmpRoot = mkdtempSync(join(tmpdir(), "obagents-mem-xproc-"));
    overrideVaultRoot(tmpRoot);
  });

  afterEach(() => {
    overrideVaultRoot(null);
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("preserves every bullet when separate processes append concurrently", { timeout: 120_000 }, async () => {
    const memoryPath = join(getAgentDir(AGENT), "MEMORY.md");
    const lockPath = `${memoryPath}.lock`;
    const goMarkerPath = join(tmpRoot, "helpers-go");

    // Zero-padded summaries: no summary may be a substring of another, or the
    // mirror's substring-based duplicate check could skip a bullet whose
    // prefix already landed (content order under contention is not call order).
    const summaries = Array.from(
      { length: HELPER_COUNT },
      (_, i) => `unique cross-process bullet #${String(i).padStart(2, "0")}`,
    );
    const helpers = summaries.map((summary, i) => spawnHelper(tmpRoot, i, goMarkerPath, summary));

    // Wait until every helper has loaded the production module and is parked
    // on the go signal, so all RMW cycles begin in the same instant and the
    // pre-fix race is deterministic rather than timing luck.
    await Promise.all(
      helpers.map((h, i) =>
        waitForFile(join(tmpRoot, `helper-${i}.ready`), 30_000).catch((err) => {
          throw new Error(`helper ${i} never became ready: ${h.stderr}\n${err}`);
        }),
      ),
    );

    // Release the herd and race it with THIS process as a fifth writer.
    writeFileSync(goMarkerPath, "1", "utf8");
    const parentAppend = appendMemoryBullet(AGENT, undefined, "decision", "unique parent-process bullet");

    const exitCodes = await Promise.all(helpers.map((h) => h.exitCode));
    const parentResult = await parentAppend;

    for (const [i, code] of exitCodes.entries()) {
      expect(
        code,
        `helper ${i} exited non-zero\nstdout: ${helpers[i]!.stdout}\nstderr: ${helpers[i]!.stderr}`,
      ).toBe(0);
    }

    // The mirror is best-effort for the caller, but under no contention every
    // unique bullet must have been appended successfully.
    expect(parentResult).toEqual({ appended: true, skipped: null });

    // External behavior only: every writer's bullet survives on disk.
    const content = readFileSync(memoryPath, "utf8");
    const lines = content.split("\n");
    for (const summary of [...summaries, "unique parent-process bullet"]) {
      // Exact-LINE match: substring checks miscount when one summary is a
      // prefix of another ("bullet 1" vs "bullet 10").
      const line = `- decision: ${summary}`;
      expect(
        lines.filter((l) => l === line).length,
        `lost bullet: "${line}"\nfinal content:\n${content}`,
      ).toBe(1);
    }

    // House convention: the lockfile is released (unlinked) once the last
    // writer leaves the critical section — nothing left behind on disk.
    expect(existsSync(lockPath)).toBe(false);
  });
});
