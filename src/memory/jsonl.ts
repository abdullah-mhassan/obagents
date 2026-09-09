import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { getAgentDir } from "../utils/paths.js";
import { EPISODES_JSONL_FILE_NAME } from "../utils/constants.js";
import type { Episode } from "./schema.js";
import { logger } from "../utils/logger.js";

export function getJsonlPath(agentName: string): string {
  return `${getAgentDir(agentName)}/${EPISODES_JSONL_FILE_NAME}`;
}

const writeQueues = new Map<string, Promise<unknown>>();

/**
 * Queue a job on the per-file write chain for an agent's mirror. Jobs for the
 * same file run strictly in order; a rebuild enqueued this way can never
 * interleave with pending appends. Errors propagate to the caller while the
 * chain itself stays alive for subsequent jobs. The map entry is dropped once
 * the chain settles so long-running processes don't accumulate entries.
 */
export function enqueueJsonlJob<T>(agentName: string, job: () => Promise<T>): Promise<T> {
  const path = getJsonlPath(agentName);
  const previous = writeQueues.get(path) ?? Promise.resolve();
  const result = previous.then(job, job);
  const tail = result.then(() => undefined, () => undefined);
  writeQueues.set(path, tail);
  void tail.finally(() => {
    if (writeQueues.get(path) === tail) {
      writeQueues.delete(path);
    }
  });
  return result;
}

/** Append one episode as a single JSON line using non-blocking asynchronous file appends. */
export function appendEpisodeToJsonl(agentName: string, episode: Episode): Promise<void> {
  const path = getJsonlPath(agentName);
  const line = JSON.stringify(episode) + "\n";

  return enqueueJsonlJob(agentName, async () => {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, line, "utf8");
  }).catch((err) => {
    // Mirror is best-effort by design; the DB is the source of truth. Still,
    // surface the failure in the log instead of swallowing it completely.
    const msg = err instanceof Error ? err.message : String(err);
    logger.warning(`episodes.jsonl mirror append failed for agent "${agentName}": ${msg}`);
  });
}

/**
 * Wait for every queued mirror job for the agent to settle. Called before
 * `rm -rf` of the agent directory so a late append can't recreate files
 * under the deleted path.
 */
export async function drainJsonlQueue(agentName: string): Promise<void> {
  const path = getJsonlPath(agentName);
  const tail = writeQueues.get(path);
  if (tail) {
    await tail.catch(() => undefined);
  }
}
