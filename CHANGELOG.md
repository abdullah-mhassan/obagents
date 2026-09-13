# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Behavior changes from the 0.0.6 review-hardening workstreams (01–09).
Each entry names the user-visible contract; details live in
`.scratch/review-0.0.6-hardening/issues/`.

### Changed
- **MCP roster block carries the memory discipline** *(behavior change)*:
  MCP-mode injected blocks now instruct `read_state` at session start and
  `update_state` after each completed task, within a byte budget
  (single-agent vs multi-agent). Previously the block was roster-only and
  agents were never told to record memory in the context they actually read.
- **Failed `link`/`sync` never destroys prior wiring** *(behavior change)*:
  rollback byte-restores pre-existing Target files instead of unlinking
  them, and graph metadata commits only after all targets succeed.
- **One MCP entry per project** *(behavior change)*: every MCP-capable
  Target registers `obagents-<projectHash>` pinned with
  `serve --project <dir>`, so two projects sharing a Target no longer
  re-point each other's routing. `unlink` retracts exactly the entry `link`
  wrote (kept while a roster-mate still uses the Target), and `diff` and
  `gateway status` check the same entry so they always agree.
  `gateway install/uninstall` take `-p/--project`.
- **Link Graph is journaled and repairable** *(behavior change)*: link
  operations write a journal intent first, so a crash or concurrent run
  leaves a recoverable record instead of silent disagreement —
  `obagents doctor` reports it, `obagents doctor --fix` rolls it forward
  and reconciles the three stores.
- **Consolidation is archive-first and scope-contained** *(behavior change)*:
  the old working memory is archived as an Episode before the summary
  overwrites it, and a consolidation prunes only its own scope's Episodes.
  All memory-write origins (CLI, `$EDITOR`, MCP) pass injection screening;
  rejected text leaves state byte-identical, and blocked content is
  redacted from the Hive audit log.
- **Canonical project identity in the CLI** *(behavior change)*: `link`
  gains `-p/--project` (a subdirectory resolves to its ancestor project
  root), `--target` is repeatable and comma-separated, and `diff` exits
  non-zero — pointing at `obagents doctor --fix` — when the Link Graph
  claims links that nothing can inspect.
- **Read surfaces default to the resolved scope** *(behavior change)*:
  `memory tree`/`search` with no project context coerce to the Global Scope
  sentinel, never to a wildcard over every project. Gateway `project`
  arguments are contained to the server's startup project tree, and
  `link_agent` only pulls Roster members.
- **Recovery is two-pass and legacy DBs regain FTS** *(behavior change)*:
  `memory rebuild-db` verifies before replacing, and pre-FTS databases get
  their full-text index backfilled on open.
- **`better-sqlite3` loads lazily** *(behavior change)*: a missing native
  build now fails only memory-touching commands with a repair hint, instead
  of breaking every command including `--help`.
- **Node floor is 22.13.0** to match `@inquirer/prompts`' engine range.

## [0.0.6] - 2026-09-09

> **Versioning reset.** 0.0.6 restarts the version line and is the first and
> only release: the earlier `0.5.0` changelog entry was never tagged or
> released, and the full git history was squashed into a single commit.
> Everything the project ever built ships in this one entry. Version numbers
> below 0.0.6 (`0.1.0`–`0.5.0`) refer to pre-reset development milestones and
> have no released artifacts.

### Added
- **Deep Memory Kernel v2** (SQLite FTS5 backend): user- and run-scoped
  Episodes alongside Agent and Project scope. Omitted user resolves to the
  local owner (never a wildcard); omitted run means durable knowledge, not
  session-ephemeral. Scope Containment holds per dimension — a consolidation
  or count scoped to one user/run/Project never touches another's rows.
- **Preference auto-extract**: preference-like entries mirror best-effort
  into the agent-global `USER.md`, so style taught once follows the agent
  across projects. A refusal leaves `USER.md` byte-identical while the
  episode and the `MEMORY.md` mirror proceed independently.
- **`update_state` raw-text input**: propose-and-record flows through the
  normal record path (dedup, mirrors, verdicts); manual `type+summary`
  writes keep working byte-identical.
- **Hybrid search switch** on `search_history`/`consult_agent` (default off):
  lexical retrieve, then vector rerank when enabled, then dedup, then
  recency fallback. Zero-match stays honestly labeled via the
  **`fallbackUsed` flag** on consult outcomes.
- **Consult-vs-prose dedup** (`mirrored_in_prose` flag): rows already
  mirrored into `MEMORY.md` can be excluded with `unmirroredOnly`; unknown
  pre-existing rows are never silently hidden.
- **`USER.md` consolidation path**: `consolidateUserPreferences` mirrors the
  `MEMORY.md` safety contract (character cap, injection screening, lockfile,
  write-summary-first, global consolidation episode, prune after) while
  marking nothing; `consolidate_agent` gains `coreFile: MEMORY (default) |
  USER` and the CLI gains `--core-file`.
- **Built-in agent archetypes** (`engineer`, `designer`, `copywriter`,
  `orchestrator`) selectable via `create --template`.
- **Prompt-injection scan on memory writes**: `update_state` summaries,
  `learn_skill` protocols, and consolidation summaries are rejected on
  instruction-injection, credential-exfiltration, or invisible-Unicode
  patterns; rejections leave state byte-identical and write no episodes.
- **Episode lifecycle columns** with version-gated migrations (`PRAGMA
  user_version`): `archived_by` marks rows covered by a consolidation so
  decay prunes only covered rows; `mirrored_in_prose` tracks the prose
  mirror; project tags migrated to canonical form.
- **Hermes-style memory curation** in the Runtime Protocol: explicit
  save/skip decision tree, and `update_state` returns `memoryFull` +
  consolidation guidance when the prose mirror hits the character cap.
- **Command Code as a first-class core target** (8 core targets) with
  project-pinned per-link MCP entries (`serve --project <dir>`; global
  installs keep `serve`).
- **`episodes.jsonl` mirror** of the episode store with `memory
  rebuild-jsonl` / `memory rebuild-db` recovery commands.
- Search knobs throughout: `top_k`/`threshold` precedence, filterable
  `metadata`, bounded `limit` parameters (positive int, max 100).

### Changed
- **Scope Containment is the memory model** *(behavior change)*: undefined
  project scope coerces to the `__global__` sentinel at every entry point
  instead of acting as a wildcard; global consolidation archives/marks only
  Global Scope rows, and per-project counters stay honest.
- **Global `needsConsolidation` verdict counts global rows only** *(behavior
  change)*: the consolidation-health signal narrows to exactly what a global
  consolidation will consume.
- **Project Tags are canonicalized via one normalization choke point**
  *(behavior change: symlinked paths merge into their real-path identity)*:
  every tag write/read normalizes through `normalizeScope`, so one directory
  reached via aliases shares one scope; the `__global__` sentinel passes
  through untouched.
- **Working-memory rewrites run under cross-process lockfiles**:
  consolidation archive-and-replace and the prose-bullet mirror acquire the
  exclusive lockfile first and release it last. Live locks are never
  reclaimed by age — stale only when the owner pid is dead.
- **Consolidation core is shared**: one read/write/store helper set and one
  `ConsolidationTarget` dispatch serve `MEMORY.md` and `USER.md` across the
  MCP tool and the CLI — no duplicated readers, writers, or target switches.
- **One spelling per concept** (review cleanups): one shared normalizer for
  scope dimensions, one Scope bundle for the travelling project/user/run
  triple, one `top_k`-precedence helper, one shared hit-text builder, one
  scope-coercion helper for MCP inputs.
- **Gateway trust boundary**: MCP tool `project`/`projectPath` arguments are
  constrained to the server's startup project tree; `consolidate_agent`
  enforces the roster check; Hive audit tool-calls log under the acting
  Project.
- **`create --force` is a full reset** including deep memory (`state.db`,
  `episodes.jsonl`, project `MEMORY.md`); recreated agents start clean.
- **Strict name validation** in CLI commands (path traversal rejected, not
  rewritten) and **reserved agent names rejected** (`__proto__`,
  `constructor`, …).
- **Registry and project-config parsing validated** (shape checks instead of
  trusting JSON).
- **Failure-safety**: graph metadata commits inside the link/unlink rollback
  scope; rollback warns on concurrent change; `deleteAgent` continues across
  projects and drains the JSONL queue before `rm`.
- **Target hygiene**: `sync` skips legacy unlink-only targets with a warning;
  block injection replaces all duplicate markers; missing MCP format adapter
  throws instead of reporting success; `gateway install/uninstall` exit
  non-zero on any failure; interactive prompts fail fast in non-TTY contexts.
- **Memory tree reflects Active Knowledge**: archival-covered rows excluded,
  neutral/global rows included consistently.
- **LIKE wildcards escaped** in project-scoped queries (`my_project` no
  longer matches `myXproject`); Claude settings edits preserve JSONC.

### Fixed
- Deleting a Consolidation Episode clears archival references
  (`archived_by`) alongside supersession links inside its existing
  transaction — no more foreign-key failure, zero dangling references.
- Rebuild parity guard opens the live database read-only: verification never
  creates WAL sidecars or mutates the store it inspects; dry-runs create no
  sidecars either.
- Unlink with a fallback agent sets the fallback as the active runtime agent.
- `learn_skill` refuses to write through symlinks and caps protocol size.
