// End-to-end smoke test for the built OB Agents CLI.
// Runs against an isolated vault: $OBAGENTS_VAULT_DIR if set, otherwise a
// disposable temp dir. A vault resolving to the real ~/.obagents is refused
// outright — the run never deletes a vault it did not create.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizePath } from "../src/utils/canonicalize-path.mjs";
import { checkForeignVault } from "./lib/vault-guard.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(repoRoot, "dist", "cli.js");
const realVaultRoot = join(homedir(), ".obagents");
const envVault = process.env.OBAGENTS_VAULT_DIR;
// A vault resolving to the real ~/.obagents (or anything inside it) is
// refused outright (R10): the smoke run must never delete a vault it did not
// create, so there is no backup/restore path and nothing to validate — it
// exits before touching disk. Both sides are canonicalized with the same
// helper the runtime resolver uses (symlinks, /private aliases, `.`/`..`
// segments, not-yet-created leaves via their nearest existing parent), so a
// symlinked alias — or a missing leaf inside the real vault — cannot bypass
// the refusal. Any foreign vault holding a Registry or remnant state is
// refused the same way, and unreadable shapes (ENOTDIR/EACCES) become a
// friendly refusal instead of a crash. See scripts/lib/vault-guard.mjs.
if (envVault) {
  const decision = checkForeignVault(envVault, realVaultRoot);
  if (!decision.allowed) {
    console.error(decision.reason);
    process.exit(1);
  }
}
// Only a vault path this run created (the default temp dir) is removed
// afterwards; a caller-supplied OBAGENTS_VAULT_DIR is left alone.
const ownsVault = !envVault;
let vaultRoot;
try {
  vaultRoot = envVault ? canonicalizePath(envVault) : join(tmpdir(), `smoke-vault-${Date.now()}`);
} catch (err) {
  console.error(`smoke: refusing to use Vault ${envVault} (cannot be inspected: ${err?.message ?? err}). Point OBAGENTS_VAULT_DIR at an empty or throwaway directory.`);
  process.exit(1);
}
const stamp = `smoke-${Date.now()}`;
const rawTemplateDir = join(tmpdir(), `smoke-template-${stamp}`);
const rawProjectDir = join(tmpdir(), `smoke-project-${stamp}`);
// Fake $HOME for every spawned CLI: PathResolver reads os.homedir(), which
// honors $HOME on POSIX, so this keeps target config writes (cursor's
// ~/.cursor/mcp.json, claude's ~/.claude.json, …) out of the real home dir.
// The vault stays controlled by OBAGENTS_VAULT_DIR above.
const smokeHome = join(tmpdir(), `smoke-home-${stamp}`);
let templateDir = rawTemplateDir;
let projectDir = rawProjectDir;

// Removal is restricted to directories this run created under the OS temp
// dir: a stray OBAGENTS_VAULT_DIR or signal-time path can never widen into a
// foreign delete. Canonicalized with the runtime helper (macOS /var ->
// /private/var aliases) so the prefix check cannot mismatch the realpath'd
// fixture dirs and leak them.
let tmpRoot;
try {
  tmpRoot = canonicalizePath(tmpdir()) + sep;
} catch (err) {
  console.error(`smoke: cannot resolve temp dir ${tmpdir()}: ${err?.message ?? err}`);
  process.exit(1);
}
function safeRm(dir) {
  if (!dir) return;
  let resolved;
  try {
    resolved = canonicalizePath(dir);
  } catch {
    return;
  }
  if (!resolved.startsWith(tmpRoot)) {
    console.error(`smoke: refusing to remove non-temp path ${resolved}`);
    return;
  }
  try {
    rmSync(resolved, { recursive: true, force: true });
  } catch (err) {
    // Cleanup runs in finally/signal handlers: a removal failure must never
    // mask the run's real result.
    console.error(`smoke: cleanup of ${resolved} failed: ${err?.message ?? err}`);
  }
}

let cleaned = false;
function removeThrowawayDirs() {
  if (cleaned) return;
  cleaned = true;
  for (const d of [templateDir, projectDir, smokeHome]) safeRm(d);
  // The default vault is a throwaway this run created; a caller-supplied
  // vault is foreign and is always left alone.
  if (ownsVault) safeRm(vaultRoot);
}

// A signal mid-run must not leave throwaway fixtures behind. The real vault
// is never touched (refused above), so there is nothing to restore here.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"]) {
  process.on(signal, () => {
    removeThrowawayDirs();
    process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : signal === "SIGHUP" ? 1 : 3));
  });
}

let failures = 0;
const ok = (label) => console.log(`  ✓ ${label}`);
const fail = (label, err) => {
  failures++;
  console.error(`  ✗ ${label}${err ? `: ${err.message ?? err}` : ""}`);
};
const assert = (cond, label) => (cond ? ok(label) : fail(label, "assertion failed"));

function run(args, cwd = repoRoot, env = {}) {
  const r = spawnSync("node", [cli, ...args], {
    cwd,
    env: { ...process.env, OBAGENTS_VAULT_DIR: vaultRoot, HOME: smokeHome, ...env },
    encoding: "utf8",
  });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
}

console.log(`\nSMOKE TEST — vault ${vaultRoot}`);

try {
  // --- preconditions ---
  if (!existsSync(cli)) {
    throw new Error("dist/cli.js not found — run `pnpm build` first.");
  }

  // --- vault setup: only throwaway locations are ever created ---
  // A caller-supplied vault that already holds a Registry, agents, or any
  // remnant state is refused by the guard above; an empty one is created
  // here. (The guard runs before any disk touch, so this only ever creates
  // the default temp vault or an empty foreign directory.)
  mkdirSync(vaultRoot, { recursive: true });
  mkdirSync(smokeHome, { recursive: true });

  // --- fixtures ---
  mkdirSync(rawTemplateDir, { recursive: true });
  templateDir = realpathSync(rawTemplateDir);
  writeFileSync(join(templateDir, "SOUL.md"), "# Smoke Template Soul\n");
  writeFileSync(join(templateDir, "MEMORY.md"), "# Smoke Template Memory\n");
  writeFileSync(join(templateDir, "USER.md"), "# Smoke Template User\n");
  mkdirSync(rawProjectDir, { recursive: true });
  projectDir = realpathSync(rawProjectDir);

  // --- 1. create ---
  run(["create", "smoke-agent"]);
  assert(existsSync(join(vaultRoot, "agents", "smoke-agent", "SOUL.md")), "create agent");

  // --- 2. create from template ---
  run(["create", "smoke-tpl", "-t", templateDir]);
  const tpl = readFileSync(join(vaultRoot, "agents", "smoke-tpl", "SOUL.md"), "utf8");
  assert(tpl.includes("Smoke Template Soul"), "create agent from template");

  // --- 2b. create from a built-in archetype (bundled templates dir) ---
  run(["create", "smoke-arch", "-t", "engineer"]);
  const archSoul = readFileSync(join(vaultRoot, "agents", "smoke-arch", "SOUL.md"), "utf8");
  assert(archSoul.includes("## Responsibilities"), "create agent from built-in archetype");
  assert(archSoul.includes("<!-- obagents:core-directives v1 -->"), "archetype SOUL has core directives");

  // --- 3. link into a project ---
  run(["link", "smoke-agent", "-t", "cursor"], projectDir);
  assert(existsSync(join(projectDir, ".cursor", "rules", "obagents.mdc")), "link agent to cursor");

  // --- 4. diff --fix reconciles drifted content ---
  writeFileSync(join(projectDir, ".cursor", "rules", "obagents.mdc"), "DRIFTED CONTENT\n");
  const diffOut = run(["diff", "--fix", "-p", projectDir]);
  const relinked = readFileSync(join(projectDir, ".cursor", "rules", "obagents.mdc"), "utf8");
  assert(relinked.includes('agent="smoke-agent"'), "diff --fix re-links drifted target");
  assert(/re-linked|re-link|fixed/i.test(diffOut), "diff --fix reports action");

  // --- 5. sync re-links registered projects ---
  run(["sync", "smoke-agent"]);
  assert(existsSync(join(projectDir, ".cursor", "rules", "obagents.mdc")), "sync agent");

  // --- 6. consolidate archives memory ---
  const beforeMem = readFileSync(join(vaultRoot, "agents", "smoke-agent", "MEMORY.md"), "utf8");
  run(["consolidate", "smoke-agent", "-s", "Smoke test summary."]);
  const afterMem = readFileSync(join(vaultRoot, "agents", "smoke-agent", "MEMORY.md"), "utf8");
  assert(afterMem.includes("Smoke test summary."), "consolidate replaces MEMORY.md");
  assert(afterMem !== beforeMem, "consolidate changed MEMORY.md");
  const epi = join(vaultRoot, "agents", "smoke-agent", "state.db");
  assert(existsSync(epi), "consolidate wrote episode store");

  // --- 7. delete cleans up ---
  run(["delete", "smoke-agent", "-y"]);
  run(["delete", "smoke-tpl", "-y"]);
  run(["delete", "smoke-arch", "-y"]);
  assert(!existsSync(join(vaultRoot, "agents", "smoke-agent")), "delete agent");
  assert(!existsSync(join(vaultRoot, "agents", "smoke-tpl")), "delete template agent");
  assert(!existsSync(join(vaultRoot, "agents", "smoke-arch")), "delete archetype agent");
} catch (err) {
  fail("smoke run aborted", err);
} finally {
  removeThrowawayDirs();
}

console.log(`\nSMOKE TEST ${failures === 0 ? "PASSED" : `FAILED (${failures})`}\n`);
process.exit(failures === 0 ? 0 : 1);
