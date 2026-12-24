// Friendly-refusal guard for the smoke harness: a caller-supplied
// (`OBAGENTS_VAULT_DIR`) Vault is foreign, so the run must never write into
// it. Plain JavaScript so `scripts/smoke.mjs` can import it with no build
// step; unit-tested by `tests/scripts/smoke-vault-guard.test.ts`.
import { existsSync, readdirSync } from "node:fs";
import { join, sep } from "node:path";
import { canonicalizePath } from "../../src/utils/canonicalize-path.mjs";

export const REGISTRY_FILE = "agents.json";
export const AGENTS_DIR = "agents";

/**
 * The isolation decision for one foreign Vault path. Never throws for
 * filesystem states (`ENOTDIR`, `EACCES`, missing paths): every unreadable
 * or unexpected shape becomes a friendly refusal, never a stack trace.
 */
export function checkForeignVault(vaultRoot, realVaultRoot) {
  let canonVault;
  let canonReal;
  try {
    canonVault = canonicalizePath(vaultRoot);
    canonReal = canonicalizePath(realVaultRoot);
  } catch (err) {
    return {
      allowed: false,
      reason: `smoke: refusing to use Vault ${vaultRoot} (cannot be inspected: ${err?.message ?? err}). Point OBAGENTS_VAULT_DIR at an empty or throwaway directory.`,
    };
  }
  if (canonVault === canonReal || canonVault.startsWith(canonReal + sep)) {
    return {
      allowed: false,
      reason:
        `smoke: refusing to run against the real Vault ${realVaultRoot} ` +
        `(OBAGENTS_VAULT_DIR points at it or inside it). Unset OBAGENTS_VAULT_DIR or point it at a throwaway directory.`,
    };
  }

  let entries;
  try {
    entries = readdirSync(canonVault);
  } catch (err) {
    const code = err?.code;
    if (code === "ENOENT") {
      // Not-yet-created throwaway: the run will create it.
      return { allowed: true };
    }
    if (code === "ENOTDIR") {
      return {
        allowed: false,
        reason: `smoke: refusing to use Vault ${vaultRoot} (not a directory). Point OBAGENTS_VAULT_DIR at an empty or throwaway directory.`,
      };
    }
    if (code === "EACCES" || code === "EPERM") {
      return {
        allowed: false,
        reason: `smoke: refusing to use Vault ${vaultRoot} (not readable: ${code}). Point OBAGENTS_VAULT_DIR at an empty or throwaway directory.`,
      };
    }
    return {
      allowed: false,
      reason: `smoke: refusing to use Vault ${vaultRoot} (cannot be inspected: ${err?.message ?? err}). Point OBAGENTS_VAULT_DIR at an empty or throwaway directory.`,
    };
  }

  // A foreign Vault holding a Registry is live state even when its agents
  // directory is absent or empty: fixtures would overwrite it with no backup.
  if (existsSync(join(canonVault, REGISTRY_FILE))) {
    return {
      allowed: false,
      reason:
        `smoke: refusing to use non-empty Vault ${vaultRoot} (OBAGENTS_VAULT_DIR holds a Registry, ${REGISTRY_FILE}). ` +
        `Point it at an empty or throwaway directory.`,
    };
  }

  // The agents directory may itself be a file or unreadable: both are
  // remnant state, reported as a refusal rather than a crash.
  let agentEntries = null;
  try {
    agentEntries = readdirSync(join(canonVault, AGENTS_DIR));
  } catch (err) {
    if (err?.code !== "ENOENT") {
      return {
        allowed: false,
        reason:
          `smoke: refusing to use Vault ${vaultRoot} (agents state cannot be inspected: ${err?.code ?? err?.message ?? err}). ` +
          `Point OBAGENTS_VAULT_DIR at an empty or throwaway directory.`,
      };
    }
  }
  if (agentEntries !== null && agentEntries.length > 0) {
    return {
      allowed: false,
      reason:
        `smoke: refusing to use non-empty Vault ${vaultRoot} (OBAGENTS_VAULT_DIR points at existing agents). ` +
        `Point it at an empty or throwaway directory.`,
    };
  }

  // Any other remnant state (journals, partial writes, stray files) refuses:
  // only a fully empty foreign directory is safe to create fixtures in.
  if (entries.length > 0) {
    return {
      allowed: false,
      reason:
        `smoke: refusing to use non-empty Vault ${vaultRoot} (OBAGENTS_VAULT_DIR holds remnant state: ${entries.join(", ")}). ` +
        `Point it at an empty or throwaway directory.`,
    };
  }

  return { allowed: true };
}
