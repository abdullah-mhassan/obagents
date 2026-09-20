export { AgentMemoryVault, type VaultOptions } from "./vault.js";
export { MemoryStore, type MemoryStoreOptions } from "./store.js";
export {
  recordMemoryEntry,
  type RecordMemoryEntryOptions,
  type RecordMemoryEntryResult,
} from "./entry.js";
export type { Episode, MirroredInProse } from "./schema.js";
export { MIRRORED_IN_PROSE, UNMIRRORED_IN_PROSE } from "./schema.js";
export type {
  SearchHit,
  AddEpisodeInput,
  ConsolidationStatus,
  SearchOptions,
  EpisodeSource,
} from "./fts.js";
export type { DatabaseOptions, DatabaseType } from "./db.js";
export { openDatabase, getDbPath } from "./db.js";
export {
  addEpisode,
  getEpisode,
  findMemoryEpisodeByContent,
  searchHistory,
  consolidationStatus,
  deleteEpisode,
  countEpisodes,
  listEpisodes,
} from "./fts.js";
export {
  consultAgentMemory,
  MEMORY_ONLY_NOTE,
  SPARSE_CONSULT_GUIDANCE,
  SPARSE_CONSULT_THRESHOLD,
  type ConsultOutcome,
  type ConsultOptions,
} from "./engine.js";
export {
  checkMemoryOverflow,
  consolidateMemory,
  consolidateUserPreferences,
  consolidateCoreFile,
  parseConsolidationTarget,
  CONSOLIDATION_TARGETS,
  type ConsolidationTarget,
  type ConsolidateOptions,
  type ConsolidateUserPreferencesOptions,
  type ConsolidateResult,
} from "./consolidation.js";
export {
  encodeProjectTag,
  normalizeScope,
  projectMatchClause,
} from "./project-tag.js";
export {
  normalizeUserId,
  normalizeRunId,
  normalizeMetadata,
  userMatchClause,
  runMatchClause,
  scopeMatchClauses,
} from "./scope.js";
export {
  migrateNow,
  runBackfillBatch,
  isBackfillComplete,
  kickOpportunisticBackfill,
  scopedStrictClause,
  scopedNeutralClause,
  getBackfillCursor,
  resetBackfillCache,
  BACKFILL_BATCH_SIZE,
  OPPORTUNISTIC_BACKFILL_BATCH_SIZE,
} from "./backfill.js";
export {
  pruneStaleEpisodes,
  type PruneOptions,
  type PruneResult,
} from "./decay.js";
export {
  rebuildJsonlFromDb,
  rebuildDbFromJsonl,
  type RebuildJsonlOptions,
  type RebuildDbOptions,
} from "./rebuild.js";
export {
  generateMemoryTree,
  type TreeOptions,
} from "./tree.js";
export {
  appendUserPreferenceBullet,
  isPreferenceLike,
} from "./preferences.js";
export {
  inferDrafts,
  proposeMemoryDrafts,
  confirmMemoryDraft,
  proposeAndRecord,
  MAX_PROPOSE_RAW_CHARS,
  type MemoryDraft,
  type ProposeAndRecordResult,
} from "./infer.js";
export type { MemoryScope } from "./scope.js";

