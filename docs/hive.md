# Hive Orchestration with OB Agents

Welcome to the Hive Orchestration guide!

OB Agents wasn't just built to manage one agent. It was built to create an ecosystem where AI agents can work together. With the **Active Layer (per-project MCP gateway entries)**, your AI agent can natively spin up, manage, and communicate with other sub-agents. 

This means you can have a "Hive Orchestrator" agent that delegates tasks to specialized sub-agents instead of trying to do everything itself.

## Gateway Registration Model

OB Agents registers one MCP entry **per project** in each MCP-capable Target's configuration — never one global entry. The entry is named `obagents-<projectHash>` (12 hex chars derived from the project's absolute path) and invokes the gateway pinned to that project:

```json
"obagents-a1b2c3d4e5f6": { "command": "obagents", "args": ["serve", "--project", "/path/to/project"] }
```

### 1. Why per-project entries

Every MCP-capable core Target stores its configuration once per user (`~/.cursor/mcp.json`, `~/.claude.json`, …). A single shared `obagents` key meant linking project B silently re-pointed project A's routing, so A's editor sessions read and wrote B's project memory. Per-project keys coexist: linking B adds `obagents-<hashB>` and leaves `obagents-<hashA>` untouched, and `unlink` retracts exactly the entry `link` wrote. The entry is shared by every agent linked to that project, so it stays while a roster-mate still uses the Target and is removed when the last one unlinks.

### 2. Per-call context & agent resolution
When an AI tool invokes an MCP tool (such as `load_agent_context`, `consult_agent`, `read_state`, or `update_state`):
1. **Project Resolution:** The gateway resolves the workspace project path from the explicit `project` parameter passed in the tool call, or falls back to the current workspace process path.
2. **Hive Roster & Active Agent:** The gateway inspects the project's `.obagents-project.json` file to load the linked **Roster** of agents and identify the project's **Active Runtime Agent**.
3. **Agent Selection:** If a `targetAgent` parameter is provided, the gateway targets that specific agent in the Vault. If omitted, the request automatically defaults to the project's Active Runtime Agent.

## Using the Hive

### 1. Spawning an Orchestrator
To get started, we provide the built-in Orchestrator archetype. Run the following command in your terminal:

```bash
obagents create orchestrator --template orchestrator
```

Link this agent to your project and register the gateway entry for it:

```bash
obagents link orchestrator --target cursor
obagents gateway install --project .
```

`gateway install` writes the same per-project entry `link` writes, so `diff --fix` and `gateway install` converge instead of fighting over the pin. `gateway status --project .` checks the same entry `diff` checks, so the two commands always agree. `gateway uninstall --project .` removes the project's entries again.

Alternatively, you can run the gateway MCP server manually:

```bash
obagents serve --project .
```

### 2. Conversing with the Orchestrator
Inside your AI chat interface, you can give high-level, complex prompts and rely on the AI to manage the rest.

**Example Prompt:**
> "I need to build a full-stack Next.js app with a PostgreSQL database. Please spawn a `db-expert` sub-agent to handle the schema, and a `frontend-ninja` to handle the React components. Link both of them to this current project."

**Behind the Scenes:**
1. The Orchestrator calls the MCP tool `create_agent` twice (for `db-expert` and `frontend-ninja`).
2. The Orchestrator calls `link_agent` for both, injecting them into your workspace's AI config files.
3. The Orchestrator reports back to you that the team is ready.

### 3. Cross-Agent Collaboration
Agents can read each other's memories! If `db-expert` makes a decision about a database schema, and `frontend-ninja` needs to know what it is:
> "Consult `db-expert`'s memory and find out what schema they used for the users table."

The Orchestrator will use the `consult_agent` MCP tool with `targetAgent: "db-expert"` to query `db-expert`'s SQLite database and retrieve the exact markdown log of the decision.

## MCP Tools Reference
Here are the tools exposed to your AI agent when using Hive Orchestration:

- `create_agent(name, description)`: Initializes a new agent in the Vault.
- `link_agent(name, targets, projectPath)`: Injects an agent's context into a specific project workspace.
- `load_agent_context(targetAgent, project)`: Dynamically retrieves another agent's rules, persona, and memory.
- `consult_agent(targetAgent, query, limit, project)`: Queries an agent's memory deterministically to discover their past decisions.
- `consolidate_agent(name, summary)`: Archives an agent's current `MEMORY.md` and replaces it with a shorter summary to save context window space. Pass `coreFile: "USER"` to consolidate the agent-global `USER.md` instead.

## MCP Target Support

Not every supported target consumes the OB Agents MCP server (the Active Layer). A target "uses MCP" if and only if its mapper descriptor declares an `mcp:` block; at `link` / `sync` time or during `obagents gateway install`, MCP configuration files write the `obagents serve` invocation into the target's MCP configuration. Targets without an `mcp:` block use only the Passive Layer (injected instructions or core file paths).

OB Agents ships a **verified core target set** (`CORE_TARGETS`): of the 8 core targets, **7 consume the MCP server** and **1 (`generic`) does not**. Targets outside the core (windsurf, roo, continue, kilo, grok, qwen, pi, swe-agent, aider) remain in the catalog for **unlink-only cleanup** of legacy wiring — they can no longer be linked.

| Target | Uses MCP? | Config file written | Wiring mechanism |
|--------|-----------|---------------------|------------------|
| `cursor` | ✅ | `~/.cursor/mcp.json` | mcpServers |
| `copilot` | ✅ | `~/.vscode/mcp.json` | servers |
| `claude-code` | ✅ | `~/.claude.json` (global) | mcpServers |
| `opencode` | ✅ | `~/.config/opencode/opencode.json` | opencode |
| `codex` | ✅ | `codex mcp add obagents` (exec) | CLI |
| `antigravity` | ✅ | `~/.gemini/config/mcp_config.json` | mcpServers |
| `command-code` | ✅ | `~/.commandcode/mcp.json` (global) | mcpServers (stdio) |
| `generic` | ❌ | `AGENT.md` | instructions only |

**Notes:**
- `codex` does not write a config file — it registers the per-project server via the `codex mcp add obagents-<projectHash> -- <bin> serve --project <dir>` CLI command at link time and removes it with `codex mcp remove obagents-<projectHash>` at clean time (kept while a roster-mate still uses it). The `--scope user` flag is passed **only when the installed Codex CLI supports it** — the CLI shape is probed at runtime (`codex mcp add --help`) rather than hard-coded.
- `claude-code` registers its MCP server in the **global** `~/.claude.json` (not a project-local `.mcp.json`); its `afterWrite` hook also adds the project's `CLAUDE.md` to `~/.claude/settings.json` `contextPaths` via JSONC-preserving edits.
- `antigravity` writes to a global Gemini config (`~/.gemini/config/mcp_config.json`) rather than a project-local file, but still consumes the MCP server.
- `command-code` registers the gateway in the **user scope** `~/.commandcode/mcp.json` with the required stdio shape (`{ transport: "stdio", command, args }`), and injects the roster block into the project's `AGENTS.md` (Command Code's memory file). Unlink retracts the project's own entry; `gateway uninstall --project <dir>` does the same outside the agent lifecycle.
- `generic` (`AGENT.md`) relies solely on the Passive Layer — it receives the agent's compiled context but exposes no MCP tools.
- Legacy entries are retired automatically: stale per-agent keys (`obagents-<agent>-<hash>`) are stripped on link, and the legacy bare `obagents` key from earlier versions is retired when it still points at our binary (a foreign entry that merely shares the name is preserved with a warning). Legacy unlink-only Targets (`windsurf`, `roo`, `continue`, …) are cleaned with `obagents unlink <agent> --target <target>`.
- If a Codex MCP registration fails, `link` **fails loudly** (non-zero exit) instead of printing a warning — a wiring failure never reports a false "Linked".

