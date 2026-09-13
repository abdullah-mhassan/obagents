# OB Agents Domain Model

Universal AI agent state synchronizer that maintains a persistent context and enables multi-agent hives across developer tools.

## Language

**Vault**:
The central storage directory (`~/.obagents`) where agent schemas, metadata, memory databases, and rules are persisted.
_Avoid_: Local store, agent database folder

**Agent**:
A named cognitive identity in the Vault, consisting of a persona, rules, working memory, and long-term episodic history.
_Avoid_: Brain, bot, worker

**Core**:
The core markdown files defining an agent's configuration. `SOUL.md` (identity and traits) and `USER.md` (user preferences and style guide) are **global** — one copy per agent. `MEMORY.md` (active working memory) is **project-scoped**: one copy per Project (see Project Tag), with a Global Scope fallback at the agent root.
_Avoid_: Agent files, triad docs

**Project**:
A local directory workspace where code is written, containing configuration files and linked to one or more agents.
_Avoid_: Repo, codebase

**ProjectVault**:
The project storage and scoping engine (`src/vault/project.ts`) owning project path normalization, project hash calculation, project configuration management, and project-scoped memory path resolution.
_Avoid_: Path resolver, project storage helper

**Link Graph**:
The set of edges connecting agents to projects and target tools, concentrated in `link-graph.ts` to prevent redundant states.
_Avoid_: Mapping table, connection registry

**Roster**:
The *static* set of agents linked to a specific project (recorded in that project's Project Config). Its runtime interpretation is the Hive.
_Avoid_: Team list, member list

**Active Runtime Agent**:
The primary agent that handles user prompts for a project by default.
_Avoid_: Main agent, default agent

**Passive Layer**:
The configuration and rules injection mechanism that copies agent rosters into local IDE/CLI configurations.
_Avoid_: Sync layer, file watcher

**VaultSync**:
The unified synchronization engine (`src/vault/sync.ts`) owning link-graph updates, target mapping, roster generation, and multi-agent target reconciliation.
_Avoid_: Workflow, sync pipeline

**Active Layer**:
The dynamic Model Context Protocol (MCP) server that exposes read, write, and search tools to GUI-based AI interfaces.
_Avoid_: Server layer, tool host

**Episode**:
A single logged historical record (e.g., milestone, decision, skill, or consolidation action) stored in the agent's database.
_Avoid_: Memory row, history entry

**Consolidation**:
The LLM-driven process that archives the current working memory (`MEMORY.md`) as a historical episode and replaces it with a concise summary.
_Avoid_: Compression, cleanup

**Archived Episode**:
A memory row covered by a Consolidation through the archival link (`archived_by`). It is historical state: excluded from active surfaces such as Active Knowledge, and eventually pruned by decay.
_Avoid_: Deleted row, stale entry

**Active Knowledge**:
The non-archived, non-superseded memory Episodes for a scope — what reads and the memory tree present as that scope's current state.
_Avoid_: Full history, all memories

**Target**:
A destination IDE/CLI tool an agent is linked into (e.g. cursor, claude-code, antigravity). The Passive Layer writes the compiled agent brain into a Target's configuration files. There are 8 verified core Targets; a fuller 17-entry catalog exists for unlink-only cleanup of legacy wiring.
_Avoid_: Tool, linked tool, injection target

**TargetAdapterEngine**:
The target mapping engine (`src/linker/engine.ts`) owning target descriptor matching, context assembly, target adapter execution, and multi-agent fallback target re-mapping.
_Avoid_: Target runner, mapper loop

**Hive**:
The runtime multi-agent system for a project: its Roster plus the Active Runtime Agent that receives user prompts. Sub-agents within it are consulted on demand via the Active Layer (MCP).
_Avoid_: Team

**Sub-agent**:
Any non-active agent within a Hive, consulted on demand via the Active Layer (MCP `consult_agent` / `load_agent_context`) rather than receiving prompts directly.
_Avoid_: Worker, child agent

**Registry**:
The central index at `~/.obagents/agents.json` mapping each agent name to lightweight metadata for fast listing, independent of the per-agent files.
_Avoid_: Index, catalog

**Agent Metadata**:
The per-agent file `agents/<name>/agent.json` recording that agent's linked Targets and linked Projects. One of the two stores that must stay consistent with the Registry and Project Config (see ADR-0001, ADR-0003).
_Avoid_: Meta, agent config

**Project Config**:
The per-project file `<project>/.obagents-project.json` recording the linked agents (the Roster) and the Active Runtime Agent for that project.
_Avoid_: Project meta

**Skill**:
A persisted, reusable capability an agent can learn and later reload, stored as `skills/<name>/SKILL.md` in the agent's vault and recorded as a skill-type Episode.
_Avoid_: Capability, routine

**Project Tag**:
A hash/slug of a project's absolute path, stored in an Episode's tags column to scope memory and context to that project. Distinct from the Global Scope.
_Avoid_: Project id, scope key

**Global Scope**:
A concrete fallback scope — one scope among peers, never a wildcard over all scopes. Memory and context not tied to a specific Project (e.g. agent settings, or tools run outside any Project) live under the `__global__` Project Tag, which also owns legacy untagged memory rows.
_Avoid_: Default scope, wildcard scope

**Scope Containment**:
The memory-model invariant that an operation scoped to S touches only rows tagged S. Undefined never widens into "everything": entry points coerce it to the `__global__` sentinel, meaning Global Scope after coercion, not all scopes at once.
_Avoid_: Wildcard scoping, implicit global reach

**Passive Target Mode**:
Target content generation for non-MCP environments (`generic` / `AGENT.md` and `swe-agent` / `swe_agent_instructions.md`) where the injected block includes the Hive roster PLUS the active agent's compiled `SOUL.md`, project-scoped `MEMORY.md`, and `USER.md` content.
_Avoid_: Static mode, fallback dump

**MCP Target Mode**:
Target content generation for MCP-capable targets (e.g. `cursor`, `windsurf`, `claude-code`, etc.) where the target file receives the compact Hive roster and dynamic memory access is provided via one gateway MCP entry per project (`obagents-<projectHash>` pinned with `serve --project <dir>`), resolving the active agent and project context per tool call (`targetAgent` / `project`).
_Avoid_: Active mode, mcp link, per-agent server

**Hard Dry-Run Guarantee**:
The contract across all mappers, graph updates, MCP registration, global settings, and external CLI hooks that running with `--dry-run` mutates zero files and executes zero external system commands.
_Avoid_: Soft dry run, preview check

