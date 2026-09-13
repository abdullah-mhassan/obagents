# Sharing & Concurrency Model

> "One brain, infinite bodies." This doc states precisely how memory is shared
> across many AI tools, what is guaranteed to be live, and what is a snapshot.

## The two layers

| Layer | Mechanism | Freshness |
|---|---|---|
| **Passive** | Compiled agent state (roster + SOUL + MEMORY + USER) injected as a marked block into tool config files (`CLAUDE.md`, `.cursor/rules/obagents.mdc`, `AGENT.md`, …) | **Snapshot** — written at `obagents link`, `obagents sync`, `obagents activate`. Does not change on its own. |
| **Active** | `obagents serve` MCP gateway (`read_state`, `update_state`, `search_history`, `consult_agent`, …) | **Live** — every call reads/writes the Vault directly. |

The passive layer is how state reaches tools that only read config files
(Cursor, Copilot, Claude Code, …). The active layer is how GUI/CLI tools read and
write the same brain in real time.

## When do the other tools see a new memory?

1. `update_state` records an episode in the FTS5 deep store **and** mirrors a
   `- <type>: <summary>` bullet into the project-scoped `MEMORY.md` under
   `## Latest state` (idempotent; refused if it would exceed `MEMORY_CHAR_LIMIT`).
2. The gateway sees it immediately (`search_history` / `consult_agent` are live).
3. The **passive** config files see it at the next `obagents sync` — the compiler
   reads `MEMORY.md`, so the mirrored bullets are included in the re-compiled
   block. Until then, the on-disk block is the previous snapshot.

Use `obagents diff` to see drift between the injected block and the freshly
compiled state; `obagents sync` re-applies it.

## Concurrency guarantees

- **Cross-process write lock.** `project.json` (`.obagents-project.json`),
  `agents.json`, and per-agent `agent.json` writes are serialized across OS
  processes via an exclusive lockfile (`<store>.lock`). Acquisition is atomic
  without ever exposing an empty lockfile: the contender writes its owner
  `pid`+`ts` record to a temp file in the same directory, then hard-links it
  into place (`link()` fails with `EEXIST` when the lock is held). There is no
  `fsync` in the lock path. A lock is stale — and reclaimed by the next
  contender — only when its owner pid is dead, or when its contents are
  unparseable (a crash remnant mid-write) and older than 10 minutes. A
  parseable lock whose owner is alive is never reclaimed by age. Acquisition
  retries with jittered backoff. This makes two `obagents serve` gateways or
  concurrent CLI invocations on the same project safe against lost
  read-modify-write updates.
- **In-process fast path.** The existing `withLock` promise-chain still
  serializes callers inside one process; the file lock is acquired first and
  released last, so ordering is preserved.
- **Working-memory rewrites are cross-process locked.** Both read-modify-write
  cycles over working memory — consolidation archive-and-replace, and the
  prose bullet mirror appended by `update_state` — hold an exclusive
  `<MEMORY.md>.lock` lockfile around the whole cycle (acquisition first,
  release last, nested inside the in-process `withLock` chain). Two gateways,
  or a gateway plus the CLI, can run a consolidation or append bullets
  concurrently without losing a summary, dropping a bullet, or
  double-archiving.
- **Episodic store (SQLite).** `better-sqlite3` is a single-connection,
  single-writer driver per process. WAL mode plus `busy_timeout = 5000` make
  reads concurrent; concurrent *writers* from separate processes queue at the
  DB level and may raise `SQLITE_BUSY` under heavy contention. `update_state`
  is an append-only insert (low risk); consolidation's store writes sit
  inside the working-memory lock above.

## Honest limitations

- Passive config files are **snapshots by design** — nothing watches them.
  If you want near-live injection, re-run `obagents sync` (or use the gateway).
- The three metadata stores are locked per-store, with a journal making
  `link`/`unlink` graph updates recoverable. A hard crash mid-operation can
  still leave an unfinished entry behind; `obagents doctor` reports every
  disagreement and `obagents doctor --fix` rolls it forward and reconciles
  the stores.
- Lock files live next to their target (`<store>.lock`) and are unlinked on
  release and on process exit. A `SIGKILL` can leave one behind; the next
  writer reclaims it via stale-lock recovery.
- Manual editing is outside every lock: an `obagents edit` (`$EDITOR`) session
  holds no working-memory lockfile, so a hand edit can still interleave with a
  gateway or CLI rewrite of the same `MEMORY.md`. Keep interactive edits clear
  of in-flight consolidations on the same agent/project.
