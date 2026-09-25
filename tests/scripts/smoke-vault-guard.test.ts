// Ticket 01: the smoke harness must refuse any foreign Vault holding a
// Registry (`agents.json`) or remnant state — not just a non-empty agents
// directory — and must turn unreadable / not-a-directory Vault shapes into a
// friendly refusal instead of a crash. Tests the pure guard in
// `scripts/lib/vault-guard.mjs` against real temp dirs (the isolated-Vault
// smoke pattern), never the real Vault.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, realpath, mkdir, writeFile, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkForeignVault } from "../../scripts/lib/vault-guard.mjs";
import { canonicalizePath } from "../../src/utils/canonicalize-path.mjs";

describe("smoke foreign-Vault guard", () => {
  let tmpRoot: string;
  let realVault: string;

  beforeEach(async () => {
    tmpRoot = await realpath(await mkdtemp(join(tmpdir(), "obagents-guard-")));
    realVault = join(tmpRoot, "real-vault");
    await mkdir(realVault, { recursive: true });
  });

  afterEach(async () => {
    await chmod(tmpRoot, 0o700).catch(() => {});
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("refuses the real Vault itself", () => {
    const decision = checkForeignVault(realVault, realVault);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("real Vault");
  });

  it("refuses a symlinked alias of the real Vault", async () => {
    const link = join(tmpRoot, "vault-alias");
    try {
      await symlink(realVault, link);
    } catch {
      return;
    }
    const decision = checkForeignVault(link, realVault);
    expect(decision.allowed).toBe(false);
  });

  it("refuses a not-yet-created leaf inside the real Vault", () => {
    const leaf = join(realVault, "not-yet-created", "leaf");
    // The leaf canonicalizes inside the real Vault identity …
    expect(canonicalizePath(leaf).startsWith(canonicalizePath(realVault))).toBe(true);
    // … so the harness refuses it instead of polluting the real Vault.
    const decision = checkForeignVault(leaf, realVault);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("real Vault");
  });

  it("refuses a foreign Vault holding only a Registry (no agents directory)", async () => {
    const foreign = join(tmpRoot, "foreign-registry-only");
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, "agents.json"), JSON.stringify({ version: 1, agents: {} }));
    const decision = checkForeignVault(foreign, realVault);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("Registry");
  });

  it("refuses a foreign Vault with existing agents", async () => {
    const foreign = join(tmpRoot, "foreign-agents");
    await mkdir(join(foreign, "agents", "some-agent"), { recursive: true });
    const decision = checkForeignVault(foreign, realVault);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("existing agents");
  });

  it("refuses a foreign Vault with remnant state but no Registry or agents", async () => {
    const foreign = join(tmpRoot, "foreign-remnant");
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, "link-journal.json"), "{}");
    const decision = checkForeignVault(foreign, realVault);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("remnant state");
  });

  it("refuses a Vault path that is a file (ENOTDIR) instead of crashing", async () => {
    const file = join(tmpRoot, "vault-file");
    await writeFile(file, "not a directory");
    const decision = checkForeignVault(file, realVault);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain("not a directory");
  });

  it("refuses an unreadable Vault (EACCES) instead of crashing", async () => {
    const locked = join(tmpRoot, "vault-locked");
    await mkdir(locked, { recursive: true });
    await chmod(locked, 0o000);
    let readable = false;
    try {
      const { readdirSync } = await import("node:fs");
      readdirSync(locked);
      readable = true;
    } catch {
      readable = false;
    }
    if (readable) {
      // Running with elevated privileges: the permission bit is not
      // enforced, so there is nothing to refuse on.
      await chmod(locked, 0o700);
      return;
    }
    const decision = checkForeignVault(locked, realVault);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/not readable|cannot be inspected/);
    await chmod(locked, 0o700);
  });

  it("allows a not-yet-created throwaway and an empty foreign directory", async () => {
    expect(checkForeignVault(join(tmpRoot, "throwaway-missing"), realVault)).toEqual({ allowed: true });
    const empty = join(tmpRoot, "throwaway-empty");
    await mkdir(empty, { recursive: true });
    expect(checkForeignVault(empty, realVault)).toEqual({ allowed: true });
  });
});
