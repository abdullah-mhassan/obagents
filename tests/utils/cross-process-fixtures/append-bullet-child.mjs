// Spawned-helper child used by the cross-process memory-lock regression
// (tests/utils/memory-cross-process.test.ts). One process = one bullet:
// it loads the REAL appendMemoryBullet from src (via the .js→.ts resolve hook
// in resolve-ts.mjs), waits on a filesystem go-signal so every helper begins
// its read-modify-write cycle in the same instant, then appends exactly one
// unique bullet to the agent-root MEMORY.md and exits.
//
// Usage:
//   node --experimental-strip-types append-bullet-child.mjs \
//     <agentName> <readyMarkerPath> <goMarkerPath> <type> <summary>
// The vault location is taken from OBAGENTS_VAULT_DIR (getVaultRoot reads it).
import { register } from "node:module";
import { existsSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

register(pathToFileURL(new URL("./resolve-ts.mjs", import.meta.url).pathname));

const [agentName, readyMarkerPath, goMarkerPath, bulletType, summary] = process.argv.slice(2);

const { appendMemoryBullet } = await import("../../../src/memory/prose-memory.js");

// Signal readiness AFTER the imports have settled, so the parent releases all
// helpers only once each of them can start its RMW cycle without further delay.
writeFileSync(readyMarkerPath, String(process.pid), "utf8");

// Synchronously spin-wait (1ms Atomics sleeps) for the go marker: no timer
// drift between "go file appears" and "RMW cycle starts".
const deadline = Date.now() + 20_000;
while (!existsSync(goMarkerPath)) {
  if (Date.now() > deadline) {
    console.error("CHILD-TIMEOUT waiting for go marker");
    process.exit(2);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
}

try {
  const result = await appendMemoryBullet(agentName, undefined, bulletType, summary);
  console.log(`CHILD-RESULT ${JSON.stringify(result)}`);
} catch (err) {
  console.error(`CHILD-ERROR ${err && err.stack ? err.stack : String(err)}`);
  process.exit(1);
}
