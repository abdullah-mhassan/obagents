import type { DatabaseType } from "./db.js";
import { openDatabase } from "./db.js";
import {
  addEpisode,
  getEpisode,
  findMemoryEpisodeByContent,
  searchHistory,
  consolidationStatus,
  deleteEpisode,
  countEpisodes,
  listEpisodes,
  resolveEffectiveLimit,
  setEpisodeMirrored as setEpisodeMirroredRow,
  type AddEpisodeInput,
  type SearchHit,
  type SearchOptions,
  type ConsolidationStatus,
} from "./fts.js";
import { toScope } from "./project-tag.js";
import { scopedStrictClause } from "./backfill.js";
import { scopeMatchClauses, type MemoryScope } from "./scope.js";
import type { Episode } from "./schema.js";
import { appendEpisodeToJsonl } from "./jsonl.js";
import {
  MEMORY_ONLY_NOTE,
  SPARSE_CONSULT_GUIDANCE,
  SPARSE_CONSULT_THRESHOLD,
  type ConsultOutcome,
  type ConsultOptions,
} from "./engine.js";

export interface VaultOptions {
  path?: string;
  inMemory?: boolean;
  db?: DatabaseType;
  /** Open the underlying DB read-only (no WAL/schema side effects). */
  readonly?: boolean;
}

export class AgentMemoryVault {
  private db: DatabaseType;
  private agentName: string;
  private ownsDb: boolean;
  private isClosed = false;

  constructor(agentName: string, options?: VaultOptions) {
    this.agentName = agentName;
    if (options?.db) {
      this.db = options.db;
      this.ownsDb = false;
    } else {
      this.db = openDatabase({
        agentName,
        path: options?.path,
        inMemory: options?.inMemory,
        readonly: options?.readonly,
      });
      this.ownsDb = true;
    }
  }

  static async use<T>(
    agentName: string,
    options: VaultOptions | undefined,
    fn: (vault: AgentMemoryVault) => Promise<T>,
  ): Promise<T> {
    const vault = new AgentMemoryVault(agentName, options);
    try {
      return await fn(vault);
    } finally {
      vault.close();
    }
  }

  get rawDb(): DatabaseType {
    return this.db;
  }

  get name(): string {
    return this.agentName;
  }

  search(query: string, options?: Omit<SearchOptions, "agentName">): SearchHit[] {
    return searchHistory(this.db, query, { agentName: this.agentName, ...options });
  }

  async consult(
    query: string,
    options?: Omit<ConsultOptions, "db" | "store">,
  ): Promise<ConsultOutcome> {
    const max = resolveEffectiveLimit(
      { limit: options?.limit, top_k: options?.top_k },
      10,
    );
    const searchArgs = {
      limit: max,
      top_k: options?.top_k,
      threshold: options?.threshold,
      hybrid: options?.hybrid,
      // Active Knowledge only: archived/superseded rows are historical, never
      // current. Applies in both lexical and hybrid modes.
      activeOnly: true as const,
      project: options?.projectDir,
      userId: options?.userId,
      runId: options?.runId,
      metadataFilter: options?.metadataFilter,
      unmirroredOnly: options?.unmirroredOnly,
    };
    const matches = this.search(query, searchArgs);
    const sparse = matches.length < SPARSE_CONSULT_THRESHOLD;
    const results =
      matches.length === 0
        ? this.search(query, { ...searchArgs, fallbackRecent: true })
        : matches;

    const outcome: ConsultOutcome = {
      results,
      note: MEMORY_ONLY_NOTE,
    };

    // Honest sparse reporting: label outcomes whose "results" are recency fill
    // from the fallback search, not genuine matches for the query. An empty
    // store supplies nothing, so the flag stays off there.
    if (matches.length === 0 && results.length > 0) {
      outcome.fallbackUsed = true;
    }

    if (sparse) {
      outcome.sparse = true;
      outcome.guidance = SPARSE_CONSULT_GUIDANCE;
    }

    return outcome;
  }

  addEpisode(input: Omit<AddEpisodeInput, "agentName">): Episode {
    return addEpisode(this.db, { ...input, agentName: this.agentName });
  }

  getEpisode(id: number): Episode | undefined {
    return getEpisode(this.db, id);
  }

  /** Mark one episode's prose-mirror flag (Ticket 06): 1=mirrored, 0=unmirrored. */
  setEpisodeMirrored(id: number, mirrored: 0 | 1): void {
    setEpisodeMirroredRow(this.db, id, mirrored);
  }

  /**
   * Mirror one episode row to episodes.jsonl with its final flag, exactly
   * once. Encapsulates the file-backed check so writers never reach into
   * rawDb internals: in-memory DBs skip by design (same rule as addEpisode).
   * Best-effort: failures never throw — the DB is the source of truth.
   */
  async mirrorEpisodeToJsonl(episode: Episode): Promise<void> {
    if (this.db.name === ":memory:") return;
    try {
      await appendEpisodeToJsonl(this.agentName, episode);
    } catch {
      // Best-effort like the prose mirror.
    }
  }

  findMemoryEpisodeByContent(
    content: string,
    scope: MemoryScope = {},
    type?: string,
  ): Episode | undefined {
    return findMemoryEpisodeByContent(this.db, this.agentName, content, scope, type);
  }

  findMemoryByContent(
    content: string,
    scope: MemoryScope = {},
    type?: string,
  ): Episode | undefined {
    return this.findMemoryEpisodeByContent(content, scope, type);
  }

  getConsolidationStatus(scope: MemoryScope = {}): ConsolidationStatus {
    return consolidationStatus(this.db, this.agentName, scope);
  }

  /**
   * Marks the agent's live `memory` rows scoped to `scope` as covered by a
   * consolidation episode via `archived_by`. Omitted dimensions never widen
   * to a wildcard (omitted project is Global Scope, omitted user is local
   * owner, omitted run is durable), so an underspecified call can only ever
   * archive one concrete scope — never every project's knowledge. Call AFTER
   * writing the consolidation archive so decay/tree treat the archived rows
   * as historical rather than active knowledge.
   */
  markSupersededByConsolidation(
    scope: MemoryScope,
    consolidationId: number,
  ): void {
    const { clause: projectClause, params: projectParams } = scopedStrictClause(this.db, toScope(scope.project));
    const { clause: scopeClause, params: scopeParams } = scopeMatchClauses(scope);
    const tx = this.db.transaction((cid: number) => {
      const rows = this.db
        .prepare(
          `SELECT id FROM episodes WHERE agent_name = ? AND source = 'memory' AND archived_by IS NULL ${projectClause} ${scopeClause}`,
        )
        .all(this.agentName, ...projectParams, ...scopeParams) as { id: number }[];
      const stmt = this.db.prepare("UPDATE episodes SET archived_by = ? WHERE id = ?");
      for (const row of rows) {
        if (row.id !== cid) {
          stmt.run(cid, row.id);
        }
      }
    });
    tx(consolidationId);
  }

  deleteEpisode(id: number): boolean {
    return deleteEpisode(this.db, id);
  }

  countEpisodes(): number {
    return countEpisodes(this.db, this.agentName);
  }

  listEpisodes(limit?: number): Episode[] {
    return listEpisodes(this.db, this.agentName, limit);
  }

  close(): void {
    if (this.ownsDb && !this.isClosed && this.db.open) {
      this.isClosed = true;
      this.db.close();
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
