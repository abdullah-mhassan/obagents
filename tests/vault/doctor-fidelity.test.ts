import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { useMemoryFileSystem, useNodeFileSystem, fs } from "../../src/utils/fs.js";
import { createAgent } from "../../src/vault/agent.js";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { vaultSyncEngine } from "../../src/vault/sync.js";
import { projectVault } from "../../src/vault/project.js";
import { repairLinkGraph } from "../../src/vault/doctor.js";

const P1 = "/virtual/p1";
const P2 = "/virtual/p2";

describe("doctor ghost-edge repair promotes a fallback Active Runtime Agent", () => {
  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    await createAgent("keeper");
    await createAgent("ghost");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
  });

  it("promotes the surviving sibling instead of clearing the Active Runtime Agent", async () => {
    await vaultSyncEngine.linkAgent("keeper", { targets: ["generic"], projectDir: P1 });
    // "ghost" owns vault state but records no edge to P1: a project-only
    // listing with no agent-side edge and no recoverable targets.
    await projectVault.updateProjectConfig(P1, (current) => ({
      ...current,
      linkedAgents: [...current.linkedAgents, "ghost"],
      activeAgent: "ghost",
    }));

    const result = await repairLinkGraph({ projectDir: P1 });
    expect(result.fixed.some((m) => m.includes('"ghost"'))).toBe(true);

    const after = await projectVault.getProjectConfig(P1);
    expect(after.linkedAgents).toEqual(["keeper"]);
    // Siblings remain: the fallback (keeper) is promoted, matching unlink
    // semantics — the project is never left without a runnable agent.
    expect(after.activeAgent).toBe("keeper");
  });

  it("clears the Active Runtime Agent only when no siblings remain", async () => {
    await createAgent("lonely");
    await projectVault.writeProjectConfig(P2, {
      linkedAgents: ["lonely"],
      activeAgent: "lonely",
    });

    const result = await repairLinkGraph({ projectDir: P2 });
    expect(result.fixed.some((m) => m.includes('"lonely"'))).toBe(true);

    const after = await projectVault.getProjectConfig(P2);
    expect(after.linkedAgents).toEqual([]);
    expect(after.activeAgent).toBeUndefined();
  });
});

describe("doctor repair skips corrupt Project Config instead of aborting", () => {  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    await createAgent("keeper");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
  });

  it("one unparseable Project never blocks remaining repair and Registry recomputation", async () => {
    await vaultSyncEngine.linkAgent("keeper", { targets: ["generic"], projectDir: P1 });
    await vaultSyncEngine.linkAgent("keeper", { targets: ["generic"], projectDir: P2 });
    // Corrupt P2's Project Config after linking: repair must still converge
    // P1 and recompute the Registry, reporting P2 instead of throwing.
    await fs.writeFile(`${P2}/.obagents-project.json`, "{ corrupt,,", "utf8");

    const result = await repairLinkGraph();
    expect(result.before.clean).toBe(false);
    expect(result.before.findings.some((f) => f.kind === "corrupt-store")).toBe(true);

    // P1's edge survived the repair alongside the corrupt sibling…
    const p1 = await projectVault.getProjectConfig(P1);
    expect(p1.linkedAgents).toContain("keeper");

    // …and the Registry was still recomputed from Agent Metadata.
    const { readRegistry } = await import("../../src/vault/registry.js");
    const registry = await readRegistry();
    expect(registry.agents["keeper"]?.targets).toContain("generic");
  });
});

describe("doctor dangling promotion survives the active-agent phase", () => {
  beforeEach(async () => {
    useMemoryFileSystem();
    overrideVaultRoot("/virtual/vault");
    await createAgent("keeper");
  });

  afterEach(() => {
    useNodeFileSystem();
    overrideVaultRoot(null);
  });

  it("keeps the promoted fallback instead of clearing it from a stale snapshot", async () => {
    await vaultSyncEngine.linkAgent("keeper", { targets: ["generic"], projectDir: P1 });
    // Dangling active agent with a runnable sibling: the dangling phase
    // promotes keeper; the active phase must not clear it back to undefined.
    await projectVault.updateProjectConfig(P1, (current) => ({
      ...current,
      linkedAgents: [...current.linkedAgents, "vanished"],
      activeAgent: "vanished",
    }));

    await repairLinkGraph({ projectDir: P1 });

    const after = await projectVault.getProjectConfig(P1);
    expect(after.linkedAgents).toEqual(["keeper"]);
    expect(after.activeAgent).toBe("keeper");
  });

  it("never promotes a non-runnable ghost sibling to active", async () => {
    await vaultSyncEngine.linkAgent("keeper", { targets: ["generic"], projectDir: P1 });
    // Active ghost with no vault state anywhere plus a runnable sibling:
    // dropping the ghost must promote the runnable keeper, never the unknown.
    await projectVault.updateProjectConfig(P1, (current) => ({
      ...current,
      linkedAgents: [...current.linkedAgents, "vanished"],
      activeAgent: "vanished",
    }));

    await repairLinkGraph({ projectDir: P1 });

    const after = await projectVault.getProjectConfig(P1);
    expect(after.activeAgent).toBe("keeper");
  });
});
