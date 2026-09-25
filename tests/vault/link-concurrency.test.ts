import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { overrideVaultRoot } from "../../src/utils/paths.js";
import { fs } from "../../src/utils/fs.js";
import { createAgent } from "../../src/vault/agent.js";
import { vaultSyncEngine } from "../../src/vault/sync.js";
import { diffProject } from "../../src/linker/diff.js";

let tmpRoot: string;
let projectDir: string;

beforeEach(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "obagents-conc-"));
  projectDir = join(tmpRoot, "project");
  overrideVaultRoot(tmpRoot);
  await fs.mkdir(projectDir, { recursive: true });
  projectDir = await realpath(projectDir);
  await createAgent("alpha");
  await createAgent("beta");
});

afterEach(async () => {
  overrideVaultRoot(null);
  await rm(tmpRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

describe("concurrent links (in-process)", () => {
  it("two simultaneous links to the same file keep both blocks and one roster", async () => {
    // The `generic` target writes one shared file (AGENT.md): without the
    // operation lock, these two read-modify-write cycles interleave and one
    // agent's block is lost.
    const [alphaOutcome, betaOutcome] = await Promise.all([
      vaultSyncEngine.linkAgent("alpha", { targets: ["generic"], projectDir }),
      vaultSyncEngine.linkAgent("beta", { targets: ["generic"], projectDir }),
    ]);

    expect(alphaOutcome.results).toHaveLength(1);
    expect(betaOutcome.results).toHaveLength(1);

    const content = await fs.readFile(join(projectDir, "AGENT.md"), "utf8");
    expect(content).toContain('agent="alpha"');
    expect(content).toContain('agent="beta"');

    const roster = await vaultSyncEngine.getAgentsForProject(projectDir);
    expect(roster).toEqual(expect.arrayContaining(["alpha", "beta"]));
  });

  it("concurrent link and unlink converge instead of diverging", async () => {
    await vaultSyncEngine.linkAgent("alpha", { targets: ["generic"], projectDir });

    await Promise.all([
      vaultSyncEngine.linkAgent("beta", { targets: ["generic"], projectDir }),
      vaultSyncEngine.unlinkAgent("alpha", { targets: ["generic"], projectDir }),
    ]);

    const { checkLinkGraph } = await import("../../src/vault/doctor.js");
    expect((await checkLinkGraph({ projectDir })).clean).toBe(true);
  });
});

describe("concurrent links (cross-process)", () => {
  it("two processes linking different agents converge on one roster and both blocks", async () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const srcDir = resolve(testDir, "../../src");
    const harnessDir = join(tmpRoot, ".test-harness");
    await fs.mkdir(harnessDir, { recursive: true });
    await fs.writeFile(
      join(harnessDir, "ts-hooks.mjs"),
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
    await fs.writeFile(
      join(harnessDir, "ts-register.mjs"),
      `import { register } from "node:module";\nregister("./ts-hooks.mjs", import.meta.url);\n`,
      "utf8",
    );
    const childPath = join(harnessDir, "link-agent-child.mjs");
    await fs.writeFile(
      childPath,
      `import { vaultSync } from ${JSON.stringify(pathToFileURL(join(srcDir, "vault/sync.ts")).href)};\n` +
        `const [agent, targets, project] = process.argv.slice(2);\n` +
        `await vaultSync.linkAgent(agent, { targets: targets.split(","), projectDir: project });\n`,
      "utf8",
    );

    const runChild = (agent: string): Promise<{ code: number; stderr: string }> =>
      new Promise((done) => {
        const child = spawn(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            "--import",
            join(harnessDir, "ts-register.mjs"),
            childPath,
            agent,
            "generic",
            projectDir,
          ],
          { env: { ...process.env, OBAGENTS_VAULT_DIR: tmpRoot } },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("close", (code) => done({ code: code ?? -1, stderr }));
      });

    // Start both at once: their read-modify-write windows overlap without
    // the cross-process operation lock.
    const [first, second] = await Promise.all([runChild("alpha"), runChild("beta")]);
    expect(`${first.code} ${first.stderr}`).toBe("0 ");
    expect(`${second.code} ${second.stderr}`).toBe("0 ");

    const content = await fs.readFile(join(projectDir, "AGENT.md"), "utf8");
    expect(content).toContain('agent="alpha"');
    expect(content).toContain('agent="beta"');

    expect(await vaultSyncEngine.getAgentsForProject(projectDir)).toEqual(
      expect.arrayContaining(["alpha", "beta"]),
    );
    const { checkLinkGraph } = await import("../../src/vault/doctor.js");
    expect((await checkLinkGraph({ projectDir })).clean).toBe(true);
  }, 60000);
});

describe("crash recovery by re-link convergence", () => {
  it("a partially written block heals on the next link", async () => {
    await vaultSyncEngine.linkAgent("alpha", { targets: ["generic"], projectDir });
    const filePath = join(projectDir, "AGENT.md");

    // Simulate SIGKILL mid-write: the graph is untouched (no intent — the
    // commit never ran), but the file holds a truncated block whose start
    // marker survived. The first re-link appends a canonical block (the
    // dangling opener is invisible to hasBlock); the second folds the whole
    // span into one block via the global replace. File writes converge to a
    // fixpoint by re-linking.
    const full = await fs.readFile(filePath, "utf8");
    expect(full).toContain('agent="alpha"');
    await fs.writeFile(filePath, full.slice(0, Math.floor(full.length / 2)), "utf8");

    // Re-link converges: file writes are pure functions of expected content.
    await vaultSyncEngine.linkAgent("alpha", { targets: ["generic"], projectDir });
    await vaultSyncEngine.linkAgent("alpha", { targets: ["generic"], projectDir });
    const healed = await fs.readFile(filePath, "utf8");
    expect(healed).toContain('agent="alpha"');
    expect(healed.match(/obagents:start/g)?.length).toBe(1);

    const drift = await diffProject(projectDir);
    const generic = drift.targets.find((t) => t.key === "generic");
    expect(generic?.status).toBe("in-sync");
  });
});
