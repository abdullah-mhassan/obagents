import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot, getAgentDir } from "../../src/utils/paths.js";
import { useNodeFileSystem } from "../../src/utils/fs.js";
import { appendMemoryBullet } from "../../src/memory/prose-memory.js";
import { fs } from "../../src/utils/fs.js";

// appendMemoryBullet is a read-modify-write cycle guarded by the per-path
// in-process chain (withLock). These tests pin that in-process semantics:
// concurrent callers inside ONE process must never lose a bullet — the
// cross-process dimension is covered by tests/utils/memory-cross-process.test.ts.
describe("appendMemoryBullet in-process serialization", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    useNodeFileSystem();
    tmpRoot = await mkdtemp(join(tmpdir(), "obagents-prose-"));
    overrideVaultRoot(tmpRoot);
  });

  afterEach(async () => {
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("preserves every bullet when many appends interleave within one process", async () => {
    const count = 12;
    // Zero-padded so no summary is a substring of another: the mirror's
    // duplicate check is substring-based (content.includes), and once a cycle
    // is wrapped in withCrossProcessLock, callers reach the in-process chain
    // in contention order rather than call order — overlapping summaries
    // would let "…bullet 10" land first and get "…bullet 1" skipped as an
    // apparent duplicate. That is existing dedupe semantics, not lock loss.
    const summaries = Array.from(
      { length: count },
      (_, i) => `in-process interleaved bullet #${String(i).padStart(2, "0")}`,
    );

    // All callers pile onto the same promise chain; each must observe the
    // previous caller's write before deciding what to append.
    const results = await Promise.all(
      summaries.map((summary) => appendMemoryBullet("prose-pinner", undefined, "decision", summary)),
    );

    expect(
      results,
      `unexpected append results: ${JSON.stringify(results)}`,
    ).toEqual(
      Array.from({ length: count }, () => ({ appended: true, skipped: null })),
    );

    const content = await readFile(join(getAgentDir("prose-pinner"), "MEMORY.md"), "utf8");
    const lines = content.split("\n");
    for (const summary of summaries) {
      // Exact-LINE match (not substring): "…bullet 1" is also a substring of
      // "…bullet 10"/"…bullet 11", so naive includes/split counting lies.
      const line = `- decision: ${summary}`;
      expect(lines.filter((l) => l === line).length, `expected exactly one "${line}"`).toBe(1);
    }
  });

  it("appends a shorter summary whose bullet text sits inside an existing longer line", async () => {
    const agent = "prose-dedup-shorter";
    const memoryPath = join(getAgentDir(agent), "MEMORY.md");
    await fs.mkdir(dirname(memoryPath), { recursive: true });
    await fs.writeFile(
      memoryPath,
      "# prose-dedup-shorter\n\n## Latest state\n\n- decision: deployed staging to eu west\n",
      "utf8",
    );

    // Substring dedup saw "deployed staging" inside the longer line above and
    // silently dropped the new summary; whole-line matching must land it.
    const result = await appendMemoryBullet(agent, undefined, "decision", "deployed staging");
    expect(result).toEqual({ appended: true, skipped: null });

    const content = await readFile(memoryPath, "utf8");
    // Whole-line presence: both the shorter summary and the original longer
    // line survive as distinct bullets.
    expect(content.split("\n")).toContain("- decision: deployed staging");
    expect(content).toContain("- decision: deployed staging to eu west");
  });

  it("still skips an exact duplicate line as a duplicate", async () => {
    const agent = "prose-dedup-exact";
    const memoryPath = join(getAgentDir(agent), "MEMORY.md");
    await fs.mkdir(dirname(memoryPath), { recursive: true });
    await fs.writeFile(
      memoryPath,
      "# prose-dedup-exact\n\n## Latest state\n\n- decision: deployed staging to eu west\n",
      "utf8",
    );

    const result = await appendMemoryBullet(agent, undefined, "decision", "deployed staging to eu west");
    expect(result).toEqual({ appended: false, skipped: "duplicate" });
  });
});
