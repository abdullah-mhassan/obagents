# OB Agents — Deep-Dive Technical Analysis

> [!NOTE]
> **History.** This doc was written against v0.3.1 (~7,000 LoC) and refreshed
> for the 0.0.6 review-hardening workstreams (01–10): §§5, 6, 9, 10, 16 now
> describe the journaled Link Graph, per-project `obagents-<hash>` entries,
> byte-restore rollback, trust-contained gateway, and isolated-vault smoke.
> For the normative contract, read [cli-reference.md](cli-reference.md),
> [hive.md](hive.md), [sharing.md](sharing.md), and the `Unreleased` section
> of [../CHANGELOG.md](../CHANGELOG.md).

> A full read-through of `abdullah-mhassan/obagents` (v0.0.6, ~11,100 LoC `src/` / ~12,900 LoC `tests/`).
> Every claim here is grounded in the source under `src/`, `templates/`, `docs/`.

---

## 1. The One-Liner

`obagents` is a **Vault-first, project-scoped, transactional synchronizer for AI agent state across a curated 8-target core** (`CORE_TARGETS`: claude-code, cursor, codex, opencode, antigravity, copilot, command-code, generic). It owns one canonical "brain" per agent (SOUL + MEMORY + USER) and pushes it to every tool you wire up, with both a **passive** (file-injection) layer and an **active** (MCP stdio server) layer. The fuller 17-entry catalog (`SUPPORTED_TARGETS`) still exists so `unlink` can clean up legacy wiring for demoted tools.

The clever bit: it treats agent → project → target as a **bidirectional graph** with invariants owned in one place (`link-graph.ts`), so a project is "linked to agent X" iff agent X is "linked to project Y" — and one write updates both sides atomically.

---

## 2. The Module Map

```
src/                         # 72 files
├── cli.ts                  # commander program, 14 subcommands
├── commands/               # 15 files — thin CLI wrappers
│   ├── create, list, delete, edit
│   ├── link, unlink, sync, activate
│   ├── diff, doctor, consolidate, serve
│   ├── memory, gateway
│   └── runner.ts           # shared `runCommand` / `fail` / `selectAgent`
├── vault/                  # the data plane
│   ├── agent.ts            # CRUD + name validation + delete-with-cleanup
│   ├── triad.ts            # SOUL/MEMORY/USER write + Core-Directives injection
│   ├── registry.ts         # agents.json (fast listing)
│   ├── project.ts          # ProjectVault — hash, .obagents-project.json, per-project memory
│   ├── metadata.ts         # agent.json — per-agent links + legacy migration
│   ├── link-graph.ts       # THE invariant owner (agent ↔ project ↔ target)
│   ├── compiler.ts         # compileAgent — assembles SOUL+MEMORY+USER+RUNTIME
│   ├── roster.ts           # compileRoster — Hive header for passive injection
│   └── sync.ts             # VaultSyncEngine — link/unlink/sync/activate orchestration
├── linker/                 # the delivery plane
│   ├── types.ts            # LinkContext, TargetAdapter, CompiledAgent
│   ├── engine.ts           # TargetAdapterEngine — owns the adapter registry
│   ├── mcp.ts              # manageMcpConfig — JSONC parse/inject/retract
│   ├── diff.ts             # LCS-based diffProject + fixDrift
│   ├── blocks.ts            # <!-- obagents:start/end --> block surgery
│   ├── adapters/mcp.ts     # 4 MCP-shape adapters (mcpServers/servers/opencode/array)
│   └── mappers/
│       ├── base.ts         # createMapper / createMarkdownMcpMapper
│       ├── declarations.ts # the full catalog of 17 DESCRIPTORS (8 core + 9 unlink-only legacy)
│       └── aider.ts        # the one custom (non-markdown) descriptor
├── mcp/                    # the active plane
│   ├── server.ts           # startMcpServer — stdio transport
│   └── tools/
│       ├── memory.ts       # read_state, update_state, search_history, learn_skill
│       ├── hive.ts         # create_agent, link_agent, consolidate_agent, load_agent_context, consult_agent
│       └── utils.ts        # withAgentContext, logToolCall, errorResult
├── memory/                 # the long-term memory plane
│   ├── schema.ts           # SQLite FTS5 schema, supersedes column migration
│   ├── db.ts               # openDatabase — WAL + FK + schema
│   ├── store.ts            # MemoryStore (re-export of AgentMemoryVault)
│   ├── vault.ts            # AgentMemoryVault — the public class
│   ├── fts.ts              # search, addEpisode, consolidation triggers, Jaccard dedup
│   ├── engine.ts           # consultAgentMemory — sparse-result guidance
│   ├── consolidation.ts    # consolidateMemory — archive + replace
│   ├── project-tag.ts      # encodeProjectTag / projectMatchClause (the tag format)
│   └── jsonl.ts            # episodes.jsonl mirror
├── utils/
│   ├── constants.ts        # magic numbers + SUPPORTED_TARGETS (17) + CORE_TARGETS (8)
│   ├── paths.ts            # PathResolver singleton — platform-specific paths
│   ├── fs.ts               # IFileSystem interface + Node + Memory impls (DI seam)
│   └── logger.ts           # chalked stdout
└── templates/
    └── archetypes/         # engineer, designer, copywriter, orchestrator
```

**~11,100 LoC TypeScript**, 60+ files. The whole thing reads in an afternoon.

---

## 3. The Vault: What's Actually On Disk

Root: `~/.obagents/` (overridable via `OBAGENTS_VAULT_DIR`).

```
~/.obagents/
├── config.json              # global settings (sparse today)
├── agents.json              # central registry: { version, agents: { name: { createdAt, targets } } }
└── agents/
    └── my-agent/
        ├── agent.json       # per-agent meta with per-project link records (with legacy migration)
        ├── SOUL.md          # personality + injected Core Directives block
        ├── MEMORY.md        # vault-default working memory
        ├── USER.md          # user prefs (omitted from compile if default)
        ├── skills/<name>/SKILL.md
        ├── episodes.jsonl   # best-effort mirror of every episode write
        ├── state.db         # SQLite FTS5 — the deep memory engine
        └── projects/<hash>/ # per-project working memory
            ├── project.json # { path, linkedAt }
            └── MEMORY.md    # project-scoped working memory
```

`<hash>` is the first 12 hex chars of `sha256(normalizeProjectPath(projectDir))` — stable across sessions, derived from the project root.

Per-project `MEMORY.md` is what `obagents serve` actually compiles into the active layer; the vault-default `MEMORY.md` is the fallback when no project is in scope. Writes to the metadata stores are guarded by sibling exclusive lockfiles (`<store>.lock`, temp-file + atomic `link()`, owner pid+timestamp, stale-lock reclamation only for dead owners or 10-minute-old unparseable remnants) so two concurrent CLI runs or `serve` gateways cannot lose read-modify-write updates.

---

## 4. The Core: SOUL / MEMORY / USER

The "triad" (`src/vault/triad.ts`) is the immutable personality + mutable working memory + user prefs contract. Two design choices stand out:

### 4.1 Core Directives are injected, not authored
Every new `SOUL.md` gets a versioned block appended:

```markdown
<!-- obagents:core-directives v1 -->
## Core Directives
- Be direct, precise, and honest.
- Always ask for clarification if requirements are ambiguous.
- Prioritize maintainable and clean solutions.

Persist learnings at milestones, unprompted. Trust AGENTS.md for what counts as a milestone in a given project; absent that file, use judgment — build passes, decisions finalized, and bugs fixed count; partial work does not.
<!-- obagents:core-directives:end -->
```

`ensureCoreDirectives()` is idempotent and upgrade-safe — bumps the version and rewrites the block; preserves user content above it. So when the directives evolve, every existing agent can be re-synced in one `obagents sync <agent>`.

### 4.2 `compileAgent` is the single source of truth for what an agent "is"
Look at `vault/compiler.ts`:

```ts
export async function compileAgent(name, projectDir?): Promise<CompiledAgent> {
  // 1. Ensure per-project MEMORY.md exists (lazy create from template)
  // 2. Read SOUL/MEMORY/USER (project-scoped MEMORY if projectDir, else vault default)
  // 3. Filter: drop empty sections, drop default USER.md (treated as "no prefs yet")
  // 4. Compute consolidation status (needsConsolidation flag, cached in `agent.json`; SQLite only on cache miss)
  // 5. Emit: ## <Section> content blocks + OB Agents Runtime Protocol trailer
}
```

The **Runtime Protocol trailer** is what tells the agent *how to use memory*:

```
- Treat SOUL.md as stable role guidance, MEMORY.md as current project context,
  and USER.md as user-provided preferences.
- Record only durable outcomes with update_state:
  - a verified build or test recovery;
  - a finalized decision;
  - a bug with both root cause and fix;
  - a completed, testable milestone.
- Keep entries atomic and concise.
- When the working-memory summary is stale, consolidate it instead of appending noise.
- Before reporting completion, run the relevant verification and state what passed.
```

So every agent — no matter whose SOUL.md it has — gets the same memory discipline. **The system prompt is the SOUL; the discipline is the runtime protocol.** That's a clean separation.

---

## 5. The Link Graph: Where Invariants Live

`src/vault/link-graph.ts` is the single module that owns the bidirectional write.
`src/vault/link-journal.ts` + `src/vault/doctor.ts` make it crash-safe and repairable.

```ts
async updateLinkState(agent, projectDir, targets, action, options) {
  // under withLinkGraphLock (one op-level lock domain for all three stores):
  //   1. repairLinkGraphLocked() — roll forward any crashed predecessor's intent
  //   2. writeLinkIntent({ agent, projectDir, targets, action }) — before first store
  //   3. write Project Config → Agent Metadata → Registry (each verified on rollback)
  //   4. clearLinkIntent() — after the last store
}
```

The invariant ("agent is linked to project iff project lists that agent") is enforced here in one module. The graph has two write APIs (`updateAgentMeta`, `updateProjectConfig`) and every mutation flows through `updateLinkState`; the Registry is treated as derived.

Crash safety: the intent record (`.linkgraph-journal.json`: `opId`, `pid`, `agentName`, `projectDir`, `targets`, `action`) is written before the first store. A crash between stores leaves the intent behind; the next `updateLinkState` entry or `obagents doctor --fix` rolls it forward. Rollback never overwrites a concurrently changed store — it restores a store only when it still holds exactly what this operation wrote, otherwise it throws `LinkGraphConflictError` and keeps the intent for `doctor --fix`.

`doctor` reports 9 finding kinds (`unfinished-intent`, `edge-missing-project-side`, `edge-missing-agent-side`, `registry-targets-mismatch`, `missing-registry-entry`, `registry-orphan`, `dangling-project-agent`, `active-agent-invalid`, `corrupt-store`). `doctor -p` scopes project discovery; intent repair itself stays global. Pure reads bypass the intent (a transient torn read is possible, never a permanent disagreement).

`getProjectsForAgent` / `getAgentsForProject` / `getTargetsForAgent` / `getActiveAgentForProject` are the read API. The `diff` command uses `getActiveAgentForProject()` to know which agent to compile against; `sync` uses `getProjectsForAgent()` to know which projects to push to.

There's a clever **legacy migration** in `vault/metadata.ts` — if `agent.json` doesn't have a `links: []` array (the old shape was flat `linkedProjects` / `linkedTargets`), `migrateAgentMeta()` rebuilds the new shape from the old keys, with a warning if it had to discard orphan targets. So `~/.myagents` users get a free upgrade.

---

## 6. The Targets: Core 8 vs the 17-Entry Catalog

`src/linker/mappers/declarations.ts` is just a typed array of `MapperDescriptor` objects — declarative, data-driven. Each descriptor declares:

| Field | Purpose |
|---|---|
| `key` | one of `SUPPORTED_TARGETS` (the 17-entry catalog) |
| `name` | display name |
| `relativePath` | project-local file to write into |
| `frontmatter?` | YAML preamble (Cursor/OpenCode) |
| `owned?` | if true, file is deleted on unlink when no other content remains |
| `passive?` | if true, use full compiled agent content (not just roster) |
| `mcp?` | `{ configPath, format }` — registers an MCP server |
| `afterWrite?` | hook for codex (CLI exec), claude-code (settings.json) |
| `afterClean?` | unhook counterpart |

**The shipped surface is `CORE_TARGETS`** (8): claude-code, cursor, codex, opencode, antigravity, copilot, command-code, generic. `listSupportedTargets()` returns these 8 — `link` (and the `link_agent` MCP tool) only advertise and accept the core; linking a target outside the core fails with an "unlink-only (legacy)" error. The other 9 catalog entries (windsurf, roo, continue, kilo, grok, qwen, pi, swe-agent, aider) stay in `SUPPORTED_TARGETS` / the `DESCRIPTORS` array **solely so `unlink` can clean up wiring left behind by older versions** — they are never written to again.

The core 8:

| Target | Path | MCP? | Notes |
|---|---|---|---|
| cursor | `.cursor/rules/obagents.mdc` | ✅ `~/.cursor/mcp.json` | own frontmatter |
| copilot | `.github/copilot-instructions.md` | ✅ `~/.vscode/mcp.json` | `servers` key |
| claude-code | `CLAUDE.md` | ✅ `~/.claude.json` (global) | **afterWrite** edits `~/.claude/settings.json` `contextPaths` |
| opencode | `.opencode/AGENTS.md` | ✅ `~/.config/opencode/opencode.json` | `mcp.servers` shape with `cwd: "."` |
| codex | `.codex/AGENTS.md` | ✅ via `codex mcp add` CLI | **no config file** — execs `codex mcp add/remove` |
| antigravity | `AGENTS.md` | ✅ `~/.gemini/config/mcp_config.json` | **global** Gemini path, not project-local |
| command-code | `AGENTS.md` | ✅ `~/.commandcode/mcp.json` (global) | stdio shape |
| generic | `AGENT.md` | ❌ | passive only |

**The key distinction**: `passive` vs `mcp`.

- **MCP targets** (7 of 8 core) get the compact **roster** (a Hive header listing available agents + active agent) injected into the markdown file, plus a per-project MCP server registration (`obagents-<projectHash>` pinned with `serve --project <dir>`) that the AI client can talk to at runtime to load the full SOUL/MEMORY/USER on demand.
- **Passive target** (1 of 8: generic) can't load content on demand, so it gets the **roster + the full compiled agent state** baked into the markdown at link time.

**Codex is special-cased**: there's no JSON config file — it shells out to `codex mcp add obagents-<projectHash> -- <bin> serve --project <dir>`. The `afterWrite` hook fires after the markdown is written; `afterClean` runs `codex mcp remove` (kept while a roster-mate still uses the Target). The `--scope user` flag is only appended when the installed CLI advertises `--scope` (probed once per process from `codex mcp add --help`), so both older and current Codex CLIs work. **Registration failures fail the link loudly** — the error is logged and rethrown, never swallowed — so `link --target codex` can never exit 0 claiming success while the server was never registered.

**Antigravity is special-cased only for its path**: it writes to the global file `~/.gemini/config/mcp_config.json`, not a project-local file — but the *key* is still per-project (`obagents-<projectHash>`), so two projects coexist as two keys in one file. `unlink` retracts exactly the entry `link` wrote (kept while a roster-mate still uses the Target, including legacy `obagents-<agent>-<hash>` and bare `obagents` retirement). `diff` and `gateway status` share the single expected-args definition in `linker/mcp-naming.ts` (`serve --project <resolved dir>`), so they always agree.

---

## 7. The Marker System: How OB Agents Coexists With Your Files

`src/linker/blocks.ts` is one of the cleverest modules. It uses HTML-comment-delimited blocks:

```
<!-- obagents:start agent="hive" generated="2026-07-31T16:00:00Z" -->
...content...
<!-- obagents:end -->
```

The functions:

- `hasBlock(content, agentName?)` — regex match
- `injectBlock(existing, block, agentName?)` — append, or replace existing block for the agent
- `removeBlock(existing, agentName?)` — strip, collapse triple-newlines to double
- `extractBlockContent(content, agentName?)` — pull out the inner content for diffing
- `buildBlock(content, agentName, generatedIso?)` — wrap with fresh timestamps

Because the start marker carries `agent="..."`, the same file can theoretically host multiple agents' blocks. The mapper now passes the agent's name per block (`base.ts` builds `buildBlock(content, context.agentName)`), so one file hosts many agents' blocks. The engine's `blockRegexFor(agentName)` / `hasAgentScopedBlock` target one agent's block, and `removeLegacyBlock` strips the older single `agent="hive"` blocks on the next write.

The **owned** flag in descriptors controls the unlink behavior: if `owned: true` and removing the block leaves the file empty, the whole file is `rm`'d. If `owned: false` (e.g. `antigravity`'s `AGENTS.md`), the block is stripped but user content is preserved.

`modifyPreservingPrefix` handles the frontmatter preamble (Cursor/OpenCode) by stripping it before the block-edit, then re-prepending — so frontmatter always stays at the top and never gets duplicated.

---

## 8. The Diff Engine

`src/linker/diff.ts` is the secret weapon. It does two checks per target:

### 8.1 Markdown drift
1. `extractBlockContent(fileContent, currentAgent)` — the actual content of that agent's obagents block
2. `targetAdapterEngine.getExpectedContent(activeAgent, dir, key, rosterContext)` — what the block *should* be, freshly compiled
3. Compare strings. If they differ → `drifted` + a unified diff. If missing → `missing`.

### 8.2 MCP registration drift
For targets with `mcp:` blocks:
1. Parse the MCP config file (JSONC — comments + trailing commas tolerated via `stripJsonComments` + `stripTrailingCommas` hand-rolled)
2. Call the format's `checkRegistration` adapter method (4 adapters in `adapters/mcp.ts`)
3. Each adapter returns `{ status: "in-sync" | "drifted" | "missing", diff? }`

Final status is the worst-of-two: any `missing` → missing, any `drifted` → drifted.

### 8.3 The unified diff is hand-rolled LCS
No npm dep. `longestCommonSubsequence()` builds the table bottom-up, then walks it to emit `+`/`-`/`  ` lines. ~50 LoC, exactly what you need for this UX.

### 8.4 `diff --fix`
`fixDrift()` iterates drifted/missing targets and calls `vaultSync.linkAgent` with `force: true` to rewrite. Exits non-zero when there's drift without `--fix`.

The important constraint: **diff is scoped strictly to targets registered for the active agent in the project**. It doesn't go fishing for `.cursor/` directories — it only checks what `linkGraph` says is linked. That's why the link graph is load-bearing.

---

## 9. The Transactional Failure-Safety

`vault/sync.ts` (`VaultSyncEngine`) is where the "transactional" claim is realized: target writes first (with byte snapshots), graph commit inside the same rollback scope last.

```ts
async linkAgent(name, options) {
  const projectDir = canonicalProjectDir(options.projectDir); // subdir → ancestor root
  const preExisting = new Set(await getTargetsForAgent(name, projectDir));
  const byteSnapshots = snapshotPreExistingTargetBytes(targets ∩ preExisting);
  const appliedTargets = [];
  try {
    for (const key of targets)
      appliedTargets.push(await targetEngine.applyTarget(name, projectDir, key, {...}));
    if (!options.dryRun)
      await graph.updateLinkState(name, projectDir, targets, "link", { replace });
  } catch (err) {
    if (!options.dryRun) {
      // remove only what this run newly created; byte-restore pre-existing files
      await removeTargets(newTargets);           // best-effort
      await restoreBytes(preExistingTargets);    // exact bytes incl. `generated` marker
    }
    throw err instanceof RollbackFailedError ? err : err; // graph never committed
  }
}
```

So if you `link orchestrator -t cursor -t opencode -t copilot` and Copilot blows up, the engine:
1. Writes Cursor ✅
2. Writes OpenCode ✅
3. Just blew up on Copilot ❌
4. Rollback: removes only the newly created Target files, **byte-restores** any pre-existing Target files from pre-run snapshots (a failed `link`/`sync` never destroys wiring that existed before the command)
5. Throws the original error; on rollback failure throws `RollbackFailedError` with manual `unlink`/`diff` recovery steps
6. **The link graph is never written** — the agent is not "linked" to any project from the CLI's perspective

`unlinkAgent` has the same pattern in reverse: removes from targets first, then commits the graph unlink last. The README's "automatic rollback on error, committing graph metadata only on success" is exactly this code.

**Multi-project sync scope**: `obagents sync <agent>` is atomic per `linkAgent` call (per project). If project $K$ fails, project $K$ rolls back without modifying graph state, while previously completed projects stay committed.

**Canonical identity**: `link`/`unlink`/`sync`/`activate`/`diff` all resolve through `resolveCanonicalProjectDir` (discovered ancestor root, else self), so a link from `repo/sub` keys the same project as a link from `repo`. `--target` is repeatable and comma-separated on both `link` and `unlink`.

A subtle but important detail: `deleteAgent()` does **target cleanup before graph removal** — the inverse order from link/unlink, because on delete you want the target files gone even if the graph write fails. The order is:

1. For each project, remove target integrations (and re-link fallback agent if any)
2. Remove project link from graph
3. `rm -rf` agent directory
4. Remove from registry

So the "failing closed on error" claim is real: if step 1 throws, you have a clean state with stale target files but no broken graph. If step 1 succeeds and step 2 throws, you have an agent with no graph entries but still on disk — recoverable.

---

## 10. The MCP Server: Active Layer

`src/mcp/server.ts` → `StdioServerTransport` with a hard-coded instruction string that primes the LLM to use `load_agent_context` for `@mentions`.

Tools registered (in `mcp/tools/`):

**Memory (the 5 "self" tools)**:
- `read_state({ targetAgent?, project? })` → compiled SOUL+MEMORY+USER (scope-contained)
- `update_state({ type, summary | rawText, supersedes?, project?, userId?, runId?, metadata? })` → structured episode write (or propose-and-record from `rawText`); screened, capped, deduped
- `propose_state({ rawText })` → local propose-only drafts, writes nothing
- `search_history({ query, limit?, top_k?, threshold?, hybrid?, global?, project?, userId?, runId?, metadataFilter?, unmirroredOnly? })` → FTS5 lexical (optional vector rerank) search
- `learn_skill({ name, protocol })` → write `skills/<name>/SKILL.md` + pointer episode (symlink-guarded, capped, screened)

**Hive (the 5 "team" tools)**:
- `create_agent({ name, description })` → `vault.createAgent`
- `link_agent({ name, targets, projectPath?, extendRoster? })` → `vaultSync.linkAgent` (core targets only; roster-guarded)
- `consolidate_agent({ name, summary, project?, userId?, runId?, coreFile? })` → archive-first `consolidateCoreFile` (`MEMORY` default, `USER` global-only; roster-checked)
- `load_agent_context({ targetAgent, project? })` → `compileAgent` of another agent (full state)
- `consult_agent({ targetAgent, query, limit?, top_k?, threshold?, hybrid?, project?, userId?, runId?, metadataFilter?, unmirroredOnly? })` → scoped search in *another* agent's vault

Trust boundary: every `project`/`projectPath` argument resolves through the gateway to the server's startup project tree (symlinks canonicalized first) — a model cannot name an arbitrary directory. `link_agent`/`consolidate_agent`/`consult_agent`/`load_agent_context` enforce the roster check (extending a non-empty roster needs `extendRoster: true`). `diff`/`gateway status` check the same per-project `obagents-<hash>` entry. Blocked memory content is redacted (hash+length) in the Hive audit log.

### 10.1 `withAgentContext` — the tool-call logging seam

`mcp/tools/utils.ts` exports `withAgentContext(agentName, toolName, options, handler)`. It wraps every memory tool so that:

```ts
return async (args) => {
  const store = new MemoryStore(agentName, ...);
  try {
    const result = await handler(args, store, options.projectDir);
    logToolCall(store, agentName, toolName, args, "ok", ...);  // Layer-1 capture
    return jsonResult(result);
  } catch (inner) {
    logToolCall(store, agentName, toolName, args, `error: ${msg}`, ...);
    throw inner;
  } finally {
    if (!options.store) store.close();
  }
};
```

The hive tools bypass this (they use a different `runHiveAction` wrapper) but **also** call `logToolCall` directly — so every state-changing tool call across both layers is captured as a `source: "tool-call"` episode. The skipped tools are the read-only / self-documenting ones: `read_state`, `search_history`, `update_state` (the latter self-documents via `source: "memory"`), `consult_agent`, `load_agent_context`.

The log line is a compact, FTS-indexable string:

```
tool=link_agent args={"name":"db-expert","targets":["cursor","claude-code"]} outcome=ok
```

Truncated to 200 chars for args, tagged with the project so it's per-project scoped.

### 10.2 `consult_agent` is deliberately "memory-only"

The tool description is emphatic:

> This is the ONLY reliably scoped way to read another agent's memory: a cheap, memory-only lookup scoped to that agent's vault (no files or web) — not task execution; do not escalate to a live sub-agent without user approval. Do NOT substitute a generic search_history, file reads, or web search to find another agent's memory — those aren't scoped to the agent and will miss it.

The `MEMORY_ONLY_NOTE` is appended to every result. If results are sparse (< 2 hits), the response also gets `sparse: true` + `guidance: SPARSE_CONSULT_GUIDANCE` — which tells the LLM to report the thin result to the user and ask before any expensive step.

The fallback when 0 matches: `fallbackRecent: true` returns the most recent episodes regardless of relevance, so a sparse search still gives the LLM something to work with.

---

## 11. The Memory Engine: SQLite FTS5, Supersedes, Consolidation

### 11.1 Schema (src/memory/schema.ts)

```sql
CREATE TABLE episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_name TEXT NOT NULL,
  source TEXT NOT NULL,         -- 'memory' | 'tool-call' | 'skill' | 'consolidation' | 'action'
  content TEXT NOT NULL,
  tags TEXT,                    -- compound "<type>,<project>" or "skill,<name>"
  supersedes INTEGER REFERENCES episodes(id),  -- new column, added by migration
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

CREATE VIRTUAL TABLE episodes_fts USING fts5(
  agent_name UNINDEXED,
  content,
  tags,
  content='episodes',           -- external content table
  content_rowid='id'
);
```

With AI/AD/AU triggers to keep FTS in sync. WAL journal mode (`busy_timeout=5000`). Foreign keys ON. Version-gated migrations via `PRAGMA user_version`: `supersedes` (v1), `archived_by` (v2, consolidation coverage), canonical Project Tag backfill (v3), `user_id`/`run_id`/`metadata`/`mirrored_in_prose` dimensions (v4+). Pre-FTS databases get their full-text index backfilled on open (probed via `_docsize`); `memory rebuild-db` is two-pass (NULL-then-fix dangling refs) with pre-replace verification.

### 11.2 The compound tag format

`src/memory/project-tag.ts` owns the `"<type>,<project>"` packing scheme. **All** structured `memory` entries write their type and project scope into the single `tags` column. The `projectMatchClause` helper builds the SQL that matches a project's rows.

```ts
encodeProjectTag("build-fixed", "/path/to/proj")
// → "build-fixed,/path/to/proj"

projectMatchClause("/path/to/proj", "e", true)
// → AND (e.source = 'skill' OR e.source = 'consolidation'
//        OR e.tags LIKE '%,__global__' OR e.tags = '__global__'
//        OR (e.tags NOT LIKE '%,/%' AND e.tags NOT LIKE '%,\%' AND e.tags NOT LIKE '%,_:%')
//        OR e.tags LIKE '%,/path/to/proj' OR e.tags = '/path/to/proj')
// with params ['/path/to/proj', '/path/to/proj,%', '%,/path/to/proj', '%,/path/to/proj,%']
```

This is gnarly. The `includeNeutral: true` variant includes skill/consolidation/global rows that don't carry a project tag, so cross-cutting memories still show up. The narrow variant (default) matches only the explicit project.

The format packs two pieces of info into one column and trades FTS-query simplicity for write-side simplicity. Tradeoff: tags are not first-class indexed (no `tag LIKE 'build-fixed,%'` optimization). At small scale this doesn't matter.

> [!TIP]
> **Future Schema Evolution (v0.2.0)**: At 10,000+ episodes, `LIKE` matches over unindexed text columns will hit a performance wall. The migration path is adding explicit columns: `ALTER TABLE episodes ADD COLUMN type TEXT; ADD COLUMN project_hash TEXT;` with a composite index `CREATE INDEX idx_episodes_project_type ON episodes(project_hash, type);`.

### 11.3 Consolidation triggers — two axes

`consolidationStatus()` returns `needsConsolidation: true` if EITHER:

1. **Volume**: ≥ 20 (`CONSOLIDATION_TRIGGER_THRESHOLD`) `memory` rows since the last `consolidation` episode for that project
2. **Redundancy**: ≥ 3 (`CONSOLIDATION_DEDUP_TRIGGER`) near-duplicate pairs among recent `memory` rows, by Jaccard overlap of 3-char shingles with threshold 0.35

`countMemorySinceLastConsolidation()` does the row counting, scoped to the project. `countNearDuplicates()` shinglizes the last 30 rows, computes pairwise Jaccard, and counts the unique set of "redundant" indices.

So `needsConsolidation` means "there's either a lot of new noise or real redundancy to collapse" — not just raw volume. To keep this off the hot path, `compileAgent` reads a cached flag from `agent.json` (`meta.consolidationCache`) and only opens SQLite when the cache misses; the cache is refreshed on every `update_state`.

### 11.4 The duplicate guard

`update_state` runs `findMemoryEpisodeByContent(agent, content, project, type)` before insert. If a live (non-superseded) row with the same content, project *and* type already exists, it returns the existing `entryId` with `duplicate: true` and does not write. The dedup keys on the four-tuple (agent, project, content, type) and skips rows already marked superseded. This was added in `docs/memory-hygiene-plan.md` after a real audit found 14-exact-dup-groups in the live vault from a batch insert that ran 3×.

### 11.5 Consolidation itself

`consolidateMemory(agent, summary, { projectDir })` (archive-first, scope-contained, screened):
1. Screens the summary (instruction-injection / credential-exfiltration / invisible-Unicode); rejection leaves state byte-identical
2. Under the cross-process `<MEMORY.md>.lock`, archives the current `MEMORY.md` as a `source: "consolidation"` episode **before** overwriting
3. Writes the new summary (max 2,500 chars — `MEMORY_CHAR_LIMIT`) to `MEMORY.md`
4. Prunes only the archived scope's rows (`archived_by`); other projects/users/runs untouched. `consolidateUserPreferences` mirrors the contract for agent-global `USER.md` (marks nothing).

The new MEMORY.md is the agent's "current view"; the archived full text lives in the SQLite store. MEMORY.md is regenerated per read by `compileAgent`, so it's always derivable from the store.

The MCP `compileAgent` already injects `needsConsolidation` into the response so the LLM can self-trigger before the buffer overflows.

### 11.6 `episodes.jsonl` mirror

Every `addEpisode` is mirrored to `episodes.jsonl` asynchronously through a per-agent write queue (`enqueueJsonlJob`), so the append never blocks the event loop. DB insert first, mirror after — the mirror needs the DB-assigned `id` and `created_at`. Mirror failures log a warning and proceed; DB is truth. Skipped for `:memory:` databases (detected via `db.name === ":memory:"`).

The plan doc is explicit about the trade-off: true WAL-first ordering would require client-generated IDs and is "not worth it now." A future `rebuild-jsonl` command would reconcile.

### 11.7 Search ranking & supersedes

`searchHistory` uses `bm25(episodes_fts) AS rank` for ranking. The `superseded_by` column is computed via scalar subquery:

```sql
(SELECT s.id FROM episodes s WHERE s.supersedes = e.id LIMIT 1) AS superseded_by
```

So when you call `update_state({ supersedes: 42 })`, the search results mark episode 42 as `[SUPERSEDED by #N]` without losing it. The pattern is "mark, don't hide" — explicit per the design doc.

### 11.8 FTS query sanitization

`sanitizeFtsQuery` splits on Unicode-aware boundaries (`query.split(/[^\p{L}\p{N}]+/u)`), so Arabic, Cyrillic, and CJK queries survive tokenization, then joins with `OR` (or preserves explicit `AND`/`OR`/`NOT`) and quotes every token. Prevents FTS5 syntax injection and keeps non-Latin full-text search working. Clever.

---

## 12. The FileSystem DI Seam

`src/utils/fs.ts` defines `IFileSystem` with a Node impl and an in-memory impl, plus a module-level `activeFS` singleton that `setFileSystem()` can swap. Every module imports `fs` from here, not `node:fs` directly. **This is how the test suite runs without touching `~/.obagents`.**

`useMemoryFileSystem()` swaps it for tests; `useNodeFileSystem()` restores. `paths.ts` also has its own DI seam via `PathResolver` + `setTargetPath()` so tests can redirect Cursor / Copilot / Antigravity paths to a temp dir.

This kind of DI is the difference between a project that has tests and one that doesn't. Nice choice.

---

## 13. The Command Runner: One Error Shell

Every command wraps its action in `runCommand(...)` from `commands/runner.ts`. The pattern:

```ts
.action(runCommand(async (agent, options) => { ... }))
```

Inside, any thrown value is caught, coerced to a string, logged via `logger.error`, and `process.exitCode = 1` is set. `fail("message")` throws a `CommandError` to signal a clean user-facing error without a stack trace. So you see only "✓ Linked orchestrator to cursor" on success and "✖ Agent foo does not exist" on failure — never a Node stack.

The shared `selectAgent()` helper handles the "if no arg, prompt from a list" pattern. `resolveProjectDir()` handles the `-g / -p / cwd` precedence for commands like `edit` and `consolidate`. Two helpers cover what would otherwise be 200 lines of duplicated boilerplate.

---

## 14. The Dry-Run Contract

`--dry-run` is **load-bearing**, not decorative. The contract is:

- `linkAgent` with `dryRun: true`: applies nothing, runs no adapter writes, doesn't touch the link graph. Reports what it *would* have done.
- `unlinkAgent` with `dryRun: true`: same.
- `sync` with `dryRun: true`: same, iterates all projects without writing.
- `diff` always reports; `--fix` is the writer.
- `--dry-run` propagates into `manageMcpConfig` (no JSON write), into mapper `apply` / `remove` (no file write), and into `afterWrite` / `afterClean` (e.g. codex CLI doesn't run).

The `MemoryFileSystem` + `PathResolver` test seam would let you prove the no-write property by spying on the FS.

---

## 15. The Plans: `docs/PLAN.md` & Friends

`docs/archive/PLAN.md` (archived; was in `docs/`) is the architectural bible. It contains the ADRs and the design history. The two recent plan documents — `docs/archive/memory-capture-plan.md` (Layer-1 capture) and `docs/archive/memory-hygiene-plan.md` (dedup guards) — are post-implementation retrospectives, not pre-implementation specs. They include actual audit evidence from the live vault (e.g. "14 exact-dup groups, IDs offset by exactly +14 — the same onboarding batch was inserted 3×") and ship with a results section ("94 rows purged, 44 junk skill dirs removed, 18 odba tags normalized"). This kind of paper trail is rare and valuable.

The orchestrator archetype (`templates/archetypes/orchestrator/SOUL.md`) is the most explicit instruction text in the repo — it tells the LLM to *consult* before spawning, *report sparse results* before escalating, and *never* substitute a generic search/file-read for an agent-scoped consult. The instruction is repeated almost verbatim in the tool descriptions and the `MEMORY_ONLY_NOTE` constant. **The system prompt, the tool description, and the runtime protocol all say the same thing three ways** — defense in depth against LLM drift.

---

## 16. The Smoke Test

`scripts/smoke.mjs` is a ~160-line end-to-end test (14 asserts) that:
1. Runs against an isolated vault (`$OBAGENTS_VAULT_DIR` if set, otherwise a throwaway temp dir) plus a fake `HOME` (so `~/.cursor/mcp.json`, `~/.claude.json`, … never touch the real home) — and **refuses** to run when `OBAGENTS_VAULT_DIR` points at the real vault; removal is restricted to temp paths, with `SIGINT`/`SIGTERM` cleanup
2. Drives the built CLI through the full lifecycle (create, template create, archetype create, link, drifted `diff --fix`, sync, consolidate, delete)
3. Asserts on filesystem state
4. Cleans up only what it created; a caller-supplied vault dir is left alone

Run via `pnpm smoke`. Required to pass in CI (`lint → typecheck → test → build → smoke`) and `prepublishOnly`. This is the closest thing the repo has to an integration test against the real filesystem, and it never touches the real vault — so it's safe to run on a working machine. Smart.

---

## 17. Design Tradeoffs I'd Flag

**Strengths:**
- One module (`link-graph.ts`) owns the cross-side invariant. Anywhere else and you'd have race conditions.
- DI seams for FS and paths make the test suite actually possible.
- Dry-run is wired through the whole stack, not bolted on.
- The compound tag format trades FTS elegance for write simplicity — fine at this scale.
- `consolidationStatus` is data-driven (rows + Jaccard), not heuristic — so it has a clear meaning.
- `consolidate_agent` is the only consolidation path — and it archives-before-overwrites, so the store is the source of truth.

**Weaknesses / sharp edges:**
> [!WARNING]
> - `antigravity` writes to a *global* path (`~/.gemini/config/mcp_config.json`) — linking the same agent from two projects clobbers. Documented but a footgun.
- `codex` shells out to the `codex` CLI on link/unlink. Since the fail-loud fix, a missing `codex` binary or failed registration surfaces as a hard link error instead of a silent success, but the CLI must be on `$PATH` to link that target at all.
- The compound `tags` column is hard to query efficiently (no leading-type index). At 10K+ episodes it would hurt. Migration path would be adding `type` and `project_hash` columns.
- The `findProjectRoot` walk-up for `.obagents-project.json` is per-command; for very large monorepos with no marker, it walks to the filesystem root every command. Minor.
- 8 core targets × 4 MCP shapes × 17 mappers (incl. legacy cleanup-only) means a lot of integration surface. The `diff` and `fix` paths are the safety net, but the safety net has to test every target.
- `<workspace_root>/.obagents-project.json` (workspace config: active & linked agents) is distinct from `~/.obagents/agents/<agent>/projects/<hash>/project.json` (vault per-project metadata). The name overlap can be confusing.
- The `update_state` duplicate guard is exact-content, not fuzzy. The Jaccard dedup is in `consolidationStatus` only. So you can have "build fixed" entries 1 and 2 that are paraphrases of each other, not exact dups, and the duplicate guard misses them. The consolidation trigger would eventually catch them, but there's a window.
- `MEMORY.md` is hand-editable, but the orchestrator template's RUNTIME PROTOCOL tells you "never hand-edit it directly; changes will be overwritten on the next consolidation." The contradiction isn't enforced.

**Things I especially liked:**
- The `CORE_DIRECTIVES` versioning — every existing agent can be upgraded in one `obagents sync`.
- The `ownsDb` + `[Symbol.dispose]` pattern on `AgentMemoryVault` — RAII-ish, no leaked connections.
- `extractBlockContent` returning the inner content for diff (so the timestamps don't cause spurious drift).
- `logToolCall`'s `try/catch` — capture must never break the tool it observes. Defensive but correct.
- `withAgentContext` and `runHiveAction` having parallel structure (both wrap a handler, both call `logToolCall`, both close the store) — consistent.

---

## 18. The Bigger Picture

OB Agents is solving a real pain: every AI coding tool wants its own config file format, its own system prompt location, its own MCP wiring, and they all want the same content (your persona + your memory + your prefs). Manually keeping 8 config formats in sync is untenable; running 8 CLI setup wizards is worse.

The interesting design move is making the **Vault** the only source of truth, and the linker subsystem a thin projection layer. The dual-layer strategy (passive injection + active MCP) lets it support tools that have rich runtime capabilities (Cursor, Copilot, Claude Code) and tools that just read files (generic AGENT.md) from the same data.

The hive orchestration is the second-order move: once the vault exists and is writable from MCP, agents can spawn and link sub-agents in it. The `consult_agent` / `load_agent_context` pair turns the hive from "many separate agents" into "one memory space with many personas."

The `0.0.6` version number and the ~11,100 LoC `src/` footprint (up from ~7,000 at v0.3.1) suggest this is "extracted from a working setup, not designed top-down" — which is a good sign. The implementation betrays the author's actual usage: the project has its own vault, its own agents, its own orchestration. The README and plans are written by someone who has run the code at scale and hit the edges.

**One sentence**: a tight, well-bounded, transactionally-safe state synchronizer that turns every tool's config files into one Vault — with a serious memory engine and a hive orchestration story bolted on, not bolted in.
