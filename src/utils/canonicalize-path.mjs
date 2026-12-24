// One canonical path helper shared by the TypeScript runtime
// (`src/utils/paths.ts`, `src/vault/project.ts`) and the smoke harness
// (`scripts/smoke.mjs`, `scripts/lib/vault-guard.mjs`).
//
// Plain JavaScript (no TypeScript syntax) on purpose: the smoke harness runs
// under plain `node` with no build step, so it cannot import from `src/*.ts`.
// Both sides import this exact module, so isolation checks in the harness can
// never diverge from the product resolver. The adjacent `.d.mts` gives the
// TypeScript side its types.
import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * Resolve `input` to one canonical absolute path.
 *
 * Existing paths resolve through `realpathSync` (symlinks, `.`/`..`
 * segments, and platform aliases such as macOS `/var` -> `/private/var`
 * converge). A not-yet-created leaf falls back to its nearest existing
 * parent: that parent is realpath-resolved and the missing remainder is
 * re-appended lexically, so a missing leaf inside a symlinked directory
 * still converges on the same identity as its ancestor root instead of
 * minting a duplicate scope.
 *
 * @throws {NodeJS.ErrnoException} ENOTDIR/EACCES/ELOOP/ENAMETOOLONG and
 * empty/whitespace input errors — fail-closed, never mints a lexical scope
 * for these states. Callers needing a never-throws isolation check must
 * catch (see safeRm in scripts/smoke.mjs for the expected pattern).
 */
export function canonicalizePath(input) {
  if (typeof input !== "string" || input.trim() === "") {
    throw new Error("canonicalizePath: input must be a non-empty string path.");
  }
  const resolved = resolve(input);
  const finish = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  try {
    return finish(realpathSync(resolved));
  } catch (err) {
    // Fail closed: only a missing leaf (ENOENT) falls back to the nearest
    // existing parent. Loops, not-a-directory segments, overlong or invalid
    // paths must throw rather than mint a lexical scope.
    if (err?.code !== "ENOENT") throw err;
  }
  // The direct realpathSync(resolved) above already failed with ENOENT, so
  // start climbing from its parent. Segments are collected leaf-first and
  // reversed exactly once after the nearest existing parent is found (O(n),
  // not O(n^2) per-level copies).
  // TODO: cap input length up-front (e.g. on `resolved.length`) to bound
  // sync I/O for attacker-controlled deep missing chains via MCP/CLI.
  const segments = [basename(resolved)];
  let parent = dirname(resolved);
  for (;;) {
    try {
      const realParent = realpathSync(parent);
      segments.reverse();
      return finish(join(realParent, ...segments));
    } catch (err) {
      // Parent still missing: keep climbing. Anything else fails closed.
      if (err?.code !== "ENOENT") throw err;
    }
    const next = dirname(parent);
    if (next === parent) {
      // Nothing resolvable (filesystem root itself is missing/unreadable):
      // return the lexical resolution rather than throwing.
      return finish(resolved);
    }
    segments.push(basename(parent));
    parent = next;
  }
}
