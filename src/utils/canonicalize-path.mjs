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
  const segments = [];
  let parent = resolved;
  for (;;) {
    const next = dirname(parent);
    if (next === parent) {
      // Nothing resolvable (filesystem root itself is missing/unreadable):
      // return the lexical resolution rather than throwing.
      return resolved;
    }
    segments.push(basename(parent));
    parent = next;
    try {
      return finish(join(realpathSync(parent), ...segments.slice().reverse()));
    } catch (err) {
      // Parent still missing: keep climbing. Anything else fails closed.
      if (err?.code !== "ENOENT") throw err;
    }
  }
}
