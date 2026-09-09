import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot, getAgentDir } from "../../src/utils/paths.js";
import { createAgent } from "../../src/vault/agent.js";
import { getCoreFilePath } from "../../src/vault/project.js";
import { openDatabase, type DatabaseType } from "../../src/memory/db.js";
import { listEpisodes } from "../../src/memory/fts.js";
import { CONSOLIDATION_TRIGGER_THRESHOLD } from "../../src/utils/constants.js";
import { recordMemoryEntry } from "../../src/memory/index.js";

const GLOBAL_MEMORY = "- decision: quokka recorded through the deep writer";

async function setupAgent(agentName: string): Promise<void> {
  if (!existsSync(getAgentDir(agentName))) {
    await createAgent(agentName);
  }
}

describe("recordMemoryEntry", () => {
  let tmpRoot: string;
  let db: DatabaseType;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), "obagents-entry-"));
    overrideVaultRoot(tmpRoot);
    db = openDatabase({ agentName: "test", inMemory: true });
  });

  afterEach(async () => {
    db.close();
    overrideVaultRoot(null);
    await rm(tmpRoot, { recursive: true, force: true });
    tmpRoot = "";
  });

  it("returns the existing entry with duplicate: true instead of writing again", async () => {
    const agent = "entry-dedup";
    await setupAgent(agent);

    const first = await recordMemoryEntry(agent, "milestone", "shipped the quokka flag", { db });
    const second = await recordMemoryEntry(agent, "milestone", "shipped the quokka flag", { db });

    expect(first.duplicate).toBeUndefined();
    expect(second.success).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.entryId).toBe(first.entryId);

    const memoryRows = listEpisodes(db, agent).filter((e) => e.source === "memory");
    expect(memoryRows.length).toBe(1);

    const content = await readFile(join(getAgentDir(agent), "MEMORY.md"), "utf8");
    const lines = content.split("\n");
    expect(lines.filter((l) => l === "- milestone: shipped the quokka flag").length).toBe(1);
  });

  it("lands a fresh Global Scope bullet in the agent-root MEMORY.md", async () => {
    const agent = "entry-global";
    await setupAgent(agent);

    const result = await recordMemoryEntry(agent, "decision", "quokka recorded through the deep writer", { db });

    expect(result.memoryAppended).toBe(true);
    expect(result.memorySkipped).toBe(null);
    const content = await readFile(join(getAgentDir(agent), "MEMORY.md"), "utf8");
    expect(content).toContain(GLOBAL_MEMORY);
  });

  it("lands a project-scoped bullet under projects/<hash>/MEMORY.md and leaves the global one untouched", async () => {
    const agent = "entry-scoped";
    await setupAgent(agent);
    const PROJECT = join(tmpdir(), "obagents-entry-proj");

    const result = await recordMemoryEntry(agent, "build-fixed", "fixed the entry pipeline", {
      project: PROJECT,
      db,
    });

    expect(result.project).toBe(PROJECT);
    expect(result.memoryAppended).toBe(true);

    const scopedContent = await readFile(getCoreFilePath(agent, "MEMORY.md", PROJECT), "utf8");
    expect(scopedContent).toContain("- build-fixed: fixed the entry pipeline");

    const globalContent = await readFile(join(getAgentDir(agent), "MEMORY.md"), "utf8");
    expect(globalContent).not.toContain("fixed the entry pipeline");
  });

  it("derives consolidation verdict fields from the store", async () => {
    const agent = "entry-verdict";
    await setupAgent(agent);

    const result = await recordMemoryEntry(agent, "decision", "verdict fields flow from the store", { db });

    expect(result.success).toBe(true);
    expect(typeof result.entryId).toBe("number");
    expect(result.needsConsolidation).toBe(false);
    expect(result.rowsSinceConsolidation).toBeGreaterThanOrEqual(1);
    expect(result.threshold).toBe(CONSOLIDATION_TRIGGER_THRESHOLD);
    expect(typeof result.nearDuplicates).toBe("number");
  });

  it("passes supersedes through to the episode and echoes it in both result shapes", async () => {
    const agent = "entry-supersedes";
    await setupAgent(agent);

    const original = await recordMemoryEntry(agent, "decision", "use postgresql for storage", { db });

    // Fresh-write shape: the replacement row carries the pointer.
    const revision = await recordMemoryEntry(agent, "decision", "use sqlite for storage", {
      supersedes: original.entryId,
      db,
    });
    expect(revision.supersedes).toBe(original.entryId);
    const revisedRow = listEpisodes(db, agent).find((e) => e.id === revision.entryId);
    expect(revisedRow?.supersedes).toBe(original.entryId);

    // Duplicate shape: re-recording the revision's own content hits dedup and
    // still echoes the requested pointer.
    const dup = await recordMemoryEntry(agent, "decision", "use sqlite for storage", {
      supersedes: original.entryId,
      db,
    });
    expect(dup.duplicate).toBe(true);
    expect(dup.supersedes).toBe(original.entryId);
  });
});
