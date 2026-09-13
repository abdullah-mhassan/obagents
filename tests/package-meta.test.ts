import { describe, it, expect } from "vitest";
import { readFile, readdir } from "node:fs/promises";
import { parse as parseYaml } from "yaml";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { ARCHETYPE_NAMES } from "../src/vault/triad.js";
import { CORE_TARGETS, SUPPORTED_TARGETS, VERSION } from "../src/utils/constants.js";
import { pathResolver } from "../src/utils/paths.js";
import { createProgram } from "../src/cli.js";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

describe("release metadata (publish blockers)", () => {
  it("declares a repository so the package is publishable", async () => {
    const pkg = await readJson(join(root, "package.json"));
    const repository = pkg.repository as { url?: string } | string | undefined;
    const url = typeof repository === "string" ? repository : repository?.url;
    expect(url, "package.json repository.url").toMatch(/github\.com\/abdullah-mhassan\/obagents/);
  });

  it("allows pnpm to build the native better-sqlite3 dependency", async () => {
    const workspace = parseYaml(await readFile(join(root, "pnpm-workspace.yaml"), "utf8")) as {
      onlyBuiltDependencies?: string[];
    };
    const onlyBuiltDependencies = workspace.onlyBuiltDependencies ?? [];
    expect(onlyBuiltDependencies, "pnpm-workspace.yaml onlyBuiltDependencies").toContain("better-sqlite3");
  });

  it("documents the real clone URL in README (no placeholder)", async () => {
    const readme = await readFile(join(root, "README.md"), "utf8");
    expect(readme).toMatch(/git clone https:\/\/github\.com\/abdullah-mhassan\/obagents\.git/);
    expect(readme).not.toMatch(/your-username|YOUR_|changeme|<your/);
  });

  it("ships the templates directory and every archetype in the create help text exists on disk", async () => {
    const pkg = await readJson(join(root, "package.json"));
    const files = (pkg.files as string[]) ?? [];
    expect(files, "package.json files includes templates").toContain("templates");

    const createSrc = await readFile(join(root, "src/commands/create.ts"), "utf8");
    expect(createSrc, "create help text lists archetypes via ARCHETYPE_NAMES").toMatch(
      /built-in archetype name \(\$\{ARCHETYPE_NAMES\.join\(", "\)\}\)/,
    );

    for (const name of ARCHETYPE_NAMES) {
      const dir = join(root, "templates", "archetypes", name);
      const entries = (await readdir(dir)).sort();
      expect(entries, `templates/archetypes/${name}`).toEqual(["MEMORY.md", "SOUL.md", "USER.md"]);
    }
  });

  it("keeps the CLI/MCP VERSION in src/utils/constants.ts in lockstep with package.json", async () => {
    const pkg = await readJson(join(root, "package.json"));
    expect(VERSION).toBe(pkg.version);
  });
});

describe("doc/source parity (docs cannot drift from src)", () => {
  const PARITY_DOCS = [
    "README.md",
    "docs/cli-reference.md",
    "docs/hive.md",
    "CONTEXT.md",
    "docs/DEEP-DIVE.md",
  ] as const;

  async function readDocs(): Promise<Record<(typeof PARITY_DOCS)[number], string>> {
    const entries = await Promise.all(
      PARITY_DOCS.map(async (doc) => [doc, await readFile(join(root, doc), "utf8")] as const),
    );
    return Object.fromEntries(entries) as Record<(typeof PARITY_DOCS)[number], string>;
  }

  it("pins the verified core target set: 8 entries, command-code included", () => {
    expect([...CORE_TARGETS].sort()).toEqual(
      ["antigravity", "claude-code", "codex", "command-code", "copilot", "cursor", "generic", "opencode"].sort(),
    );
    expect(SUPPORTED_TARGETS).toHaveLength(17);
    expect(SUPPORTED_TARGETS.filter((t) => !(CORE_TARGETS as readonly string[]).includes(t))).toHaveLength(9);
  });

  it("names every core target in the live docs, with command-code as core (never legacy)", async () => {
    const docs = await readDocs();
    for (const target of CORE_TARGETS) {
      for (const doc of ["README.md", "docs/cli-reference.md", "docs/hive.md"] as const) {
        expect(docs[doc], `${doc} must name core target ${target}`).toContain(`\`${target}\``);
      }
    }
    const legacySentence = docs["docs/cli-reference.md"].match(
      /Targets outside the core.*?old wiring\./s,
    )?.[0];
    expect(legacySentence, "cli-reference legacy sentence").toBeDefined();
    expect(legacySentence, "command-code is core, not legacy").not.toContain("command-code");
    for (const doc of ["CONTEXT.md", "docs/DEEP-DIVE.md"] as const) {
      expect(docs[doc], `${doc} core-target count`).toMatch(/8 (verified core|core targets|config formats)/);
      expect(docs[doc], `${doc} must not claim 7 core targets`).not.toMatch(/7 (verified core|core targets|config formats)/);
    }
  });

  it("records the real per-target MCP paths from src/utils/paths.ts in docs/hive.md", async () => {
    const hive = await readFile(join(root, "docs/hive.md"), "utf8");
    const fakeHome = "/home/parity-check";
    pathResolver.setHomeDir(fakeHome);
    try {
      const getters = [
        pathResolver.getCursorMcpPath.bind(pathResolver),
        pathResolver.getCopilotMcpPath.bind(pathResolver),
        pathResolver.getClaudeCodeMcpPath.bind(pathResolver),
        pathResolver.getOpenCodeMcpPath.bind(pathResolver),
        pathResolver.getAntigravityMcpPath.bind(pathResolver),
        pathResolver.getCommandCodeMcpPath.bind(pathResolver),
      ];
      for (const get of getters) {
        const homeRelative = relative(fakeHome, get());
        expect(homeRelative.startsWith(".."), `${get} must stay under the home dir`).toBe(false);
        expect(hive, `hive.md must document MCP path ~/${homeRelative}`).toContain(`~/${homeRelative}`);
      }
    } finally {
      pathResolver.reset();
    }
    // The two paths this ticket caught drifting: bare project-local forms.
    expect(hive, "cursor MCP path is global").not.toContain("`.cursor/mcp.json`");
    expect(hive, "opencode MCP path is global").not.toContain("`opencode.json`");
    // Codex contract: removed at clean time, kept while a roster-mate uses it.
    expect(hive, "codex removal wording").toContain("codex mcp remove");
    expect(hive, "codex roster-mate retention").toMatch(/roster-mate/);
  });

  it("lists every shipped CLI command and memory subcommand in the reference docs", async () => {
    const cliReference = await readFile(join(root, "docs/cli-reference.md"), "utf8");
    const readme = await readFile(join(root, "README.md"), "utf8");
    const program = createProgram();
    const topLevel = program.commands.map((cmd) => cmd.name());
    expect(topLevel).toContain("doctor");
    expect(topLevel).toContain("memory");
    for (const name of topLevel) {
      expect(cliReference, `cli-reference must document \`${name}\``).toContain(`obagents ${name}`);
      expect(readme, `README command table must list \`${name}\``).toContain(`obagents ${name}`);
    }
    const memory = program.commands.find((cmd) => cmd.name() === "memory")!;
    for (const sub of memory.commands.map((cmd) => cmd.name())) {
      expect(cliReference, `cli-reference must document \`memory ${sub}\``).toContain(`memory ${sub}`);
    }
    const gateway = program.commands.find((cmd) => cmd.name() === "gateway")!;
    for (const sub of gateway.commands.map((cmd) => cmd.name())) {
      expect(cliReference, `cli-reference must document \`gateway ${sub}\``).toContain(`gateway ${sub}`);
    }
  });
});
