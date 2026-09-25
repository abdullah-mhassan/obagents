// Ticket 01: the shared Roster/Project normalization helper for Hive entry
// points. Standalone (no-gateway) tools must normalize the explicit project
// and the server default symmetrically, and every pre-check message plus
// audit tag must use the canonical Project identity (ancestor root), exactly
// like link enforcement does.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, realpath, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { normalizeProjectOption, resolveHiveProjectDir } from "../../src/vault/project.js";
import { createAgent, agentExists } from "../../src/vault/agent.js";
import { vaultGraph } from "../../src/vault/link-graph.js";
import { openDatabase, type DatabaseType } from "../../src/memory/db.js";
import { registerTools } from "../../src/mcp/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

interface CapturedTool {
  name: string;
  handler: (args: Record<string, unknown>) => Promise<{ content: { type: string; text: string }[]; isError?: boolean }>;
}

function captureTools(server: McpServer): CapturedTool[] {
  const captured: CapturedTool[] = [];
  const originalTool = server.tool.bind(server);
  (server as unknown as { tool: (name: string, description: string, schema: Record<string, unknown>, cb: (args: Record<string, unknown>) => Promise<unknown>) => unknown }).tool =
    function patchedTool(name, description, schema, cb) {
      captured.push({ name, handler: async (args) => (await cb(args)) as { content: { type: string; text: string }[]; isError?: boolean } });
      return originalTool(name as never, description as never, schema as never, cb as never);
    };
  return captured;
}

function parseBody(result: { content: { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

let tmpRoot: string;
let db: DatabaseType;
let dbOpen = false;

async function setupHive(agentName: string, options: { projectDir?: string } = {}): Promise<Map<string, CapturedTool>> {
  if (!tmpRoot) {
    tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "obagents-hive-norm-")));
    overrideVaultRoot(tmpRoot);
  }
  if (!dbOpen) {
    db = openDatabase({ agentName: "test", inMemory: true });
    dbOpen = true;
  }
  if (!agentExists(agentName)) {
    await createAgent(agentName);
  }
  const server = new McpServer({ name: "test", version: "0.0.0" });
  const captured = captureTools(server);
  registerTools(server, agentName, { db, projectDir: options.projectDir });
  return new Map(captured.map((t) => [t.name, t]));
}

async function teardown(): Promise<void> {
  if (dbOpen && db) {
    db.close();
    dbOpen = false;
  }
  overrideVaultRoot(null);
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true });
    tmpRoot = "";
  }
}

describe("shared Hive Roster/Project normalization", () => {
  beforeEach(async () => {
    tmpRoot = "";
  });
  afterEach(teardown);

  it("normalizes the explicit project and the server default symmetrically", () => {
    const root = join(tmpRoot || "/x", "proj");
    expect(normalizeProjectOption(undefined, undefined)).toBeUndefined();
    expect(normalizeProjectOption("", "")).toBeUndefined();
    // An empty explicit project falls back to the server default (normalized).
    expect(normalizeProjectOption("", root)).toBe(normalizeProjectOption(root));
    expect(normalizeProjectOption(root)).toBe(normalizeProjectOption(undefined, root));
  });

  it("link_agent enforces the ancestor-root roster from a subdirectory and names the root", async () => {
    const member = "hive-member";
    const outsider = "hive-outsider";
    const tools = await setupHive(member);
    if (!agentExists(outsider)) await createAgent(outsider);

    const root = join(tmpRoot, "hive-proj");
    const sub = join(root, "sub");
    await mkdir(sub, { recursive: true });
    await vaultGraph.link(member, ["generic"], root);

    const result = await tools.get("link_agent")!.handler({ name: outsider, targets: ["generic"], projectPath: sub });
    expect(result.isError).toBe(true);
    const body = parseBody(result) as { error: string };
    // Pre-check message uses the canonical root identity, not the subdir.
    expect(body.error).toContain(`project "${root}"`);
    expect(body.error).not.toContain(join(root, "sub"));
    expect(body.error).toContain("extendRoster");
    // Enforcement agrees: the outsider was not linked anywhere.
    expect(await vaultGraph.getAgentsForProject(root)).toEqual([member]);
  });

  it("link_agent from a subdirectory lands on the canonical root (no duplicate scope)", async () => {
    const member = "hive-member-two";
    const tools = await setupHive(member);

    const root = join(tmpRoot, "hive-proj-two");
    const sub = join(root, "sub");
    await mkdir(sub, { recursive: true });
    // The root roster already exists: linking from the subdir must join it,
    // not seed a second project scope beside it.
    await vaultGraph.link(member, ["generic"], root);

    const result = await tools.get("link_agent")!.handler({ name: member, targets: ["cursor"], projectPath: sub });
    expect(result.isError).toBeFalsy();
    const body = parseBody(result) as { success: boolean; outcome: { projectDir: string } };
    expect(body.success).toBe(true);
    expect(body.outcome.projectDir).toBe(root);
    expect(await vaultGraph.getAgentsForProject(root)).toEqual([member]);
    expect(await vaultGraph.getAgentsForProject(sub)).toEqual([member]);
    // No phantom Project Config was minted beside the subdir.
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(sub, ".obagents-project.json"))).toBe(false);
  });

  it("roster checks resolve a subdirectory to the root roster (consult/load reject non-members)", async () => {
    const member = "hive-member-three";
    const other = "hive-other-three";
    const tools = await setupHive(member);
    if (!agentExists(other)) await createAgent(other);

    const rootA = join(tmpRoot, "hive-proj-three-a");
    const subA = join(rootA, "sub");
    await mkdir(subA, { recursive: true });
    await vaultGraph.link(member, ["generic"], rootA);

    const rootB = join(tmpRoot, "hive-proj-three-b");
    const subB = join(rootB, "sub");
    await mkdir(subB, { recursive: true });
    await vaultGraph.link(other, ["generic"], rootB);

    // Member reads through its own root's subdir.
    const consulted = await tools.get("consult_agent")!.handler({ targetAgent: "hive-member-three", query: "anything", project: subA });
    expect(consulted.isError).toBeFalsy();

    // Through another roster's subdir the canonical root roster rejects.
    const foreign = await tools.get("load_agent_context")!.handler({ targetAgent: "hive-member-three", project: subB });
    expect(foreign.isError).toBe(true);
    const foreignText = JSON.stringify(foreign.content);
    expect(foreignText).toContain(rootB);
    expect(foreignText).not.toContain(subB);
    expect(foreignText).toContain("not linked");
  });

  it("a non-member cannot read through a subdirectory that has no roster of its own", async () => {
    const member = "hive-member-four";
    const stranger = "hive-stranger-four";
    const tools = await setupHive(member);
    if (!agentExists(stranger)) await createAgent(stranger);

    const root = join(tmpRoot, "hive-proj-four");
    const sub = join(root, "sub");
    await mkdir(sub, { recursive: true });
    await vaultGraph.link(member, ["generic"], root);

    // The subdir carries no Project Config of its own: without canonical
    // resolution the roster lookup would see an empty roster and wave the
    // non-member through. The canonical root roster must reject it.
    const result = await tools.get("load_agent_context")!.handler({ targetAgent: stranger, project: sub });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("not linked");
  });

  it("resolveHiveProjectDir canonicalizes subdirectories to the ancestor root", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "obagents-hive-canon-")));
    try {
      const root = join(base, "hive-proj-canon");
      const sub = join(root, "sub");
      await mkdir(sub, { recursive: true });
      await writeFile(join(root, ".obagents-project.json"), JSON.stringify({ linkedAgents: [] }));
      expect(resolveHiveProjectDir(sub)).toBe(root);
      expect(resolveHiveProjectDir(join(root, "not-yet-created"))).toBe(root);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("hive audit tags land on the canonical project (link into subdir)", async () => {
    const member = "hive-member-five";
    const tools = await setupHive(member, { projectDir: join(tmpRoot, "startup") });

    const root = join(tmpRoot, "hive-proj-five");
    const sub = join(root, "sub");
    await mkdir(sub, { recursive: true });
    await vaultGraph.link(member, ["generic"], root);

    const result = await tools.get("link_agent")!.handler({
      name: member,
      targets: ["cursor"],
      projectPath: sub,
      extendRoster: true,
    });
    expect(result.isError).toBeFalsy();

    // The tool-call Episode is tagged with the canonical root project, so
    // per-project reads from the root find it.
    const { searchHistory } = await import("../../src/memory/fts.js");
    const hits = searchHistory(db, "tool=link_agent", { agentName: member, global: true });
    const logged = hits.find((h) => h.source === "tool-call" && h.content.includes("tool=link_agent"));
    expect(logged).toBeDefined();
    const { encodeProjectTag } = await import("../../src/memory/project-tag.js");
    expect(logged?.tags).toBe(encodeProjectTag("tool-call", root));
  });
});
