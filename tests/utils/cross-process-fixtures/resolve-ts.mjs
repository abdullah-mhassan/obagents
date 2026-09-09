// Module resolve hook that lets a plain `node` child process execute this
// repository's TypeScript sources directly. The src tree imports its own
// modules with `.js` specifiers (`./mutex.js`) while the files on disk are
// `.ts`, which Node's built-in type stripping does NOT remap. This hook
// rewrites any relative/absolute specifier ending in `.js` onto its sibling
// `.ts` source when that source exists, then hands Node the `.ts` URL (type
// stripping handles the rest — the graph touched by the memory writers uses
// only erasable syntax). Registered by append-bullet-child.mjs via
// `module.register` so spawned helpers exercise the REAL production code.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

export async function resolve(specifier, context, nextResolve) {
  if (specifier.endsWith(".js") && !specifier.startsWith("node:")) {
    try {
      const jsUrl = new URL(specifier, context.parentURL ?? undefined);
      const tsUrl = new URL(jsUrl.href.replace(/\.js$/, ".ts"));
      if (existsSync(fileURLToPath(tsUrl))) {
        return { url: tsUrl.href, format: "module-typescript", shortCircuit: true };
      }
    } catch {
      // Not resolvable as a file URL (bare specifier etc.) — defer below.
    }
  }
  return nextResolve(specifier, context);
}
