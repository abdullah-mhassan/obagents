import type { DatabaseType } from "./db.js";
import { openDatabase } from "./db.js";
import type { Episode } from "./schema.js";
import { toScope } from "./project-tag.js";
import { scopedNeutralClause } from "./backfill.js";
import { scopeMatchClauses } from "./scope.js";

export interface TreeOptions {
  db?: DatabaseType;
  projectDir?: string;
  limitRecentToolCalls?: number;
  /** Optional user dimension; omitted means local owner, never wildcard. */
  userId?: string | null;
  /** Optional run dimension; omitted means durable, never wildcard. */
  runId?: string | null;
}

export function generateMemoryTree(
  agentName: string,
  options: TreeOptions = {},
): string {
  const ownsDb = !options.db;
  const db = options.db ?? openDatabase({ agentName });
  const toolCallLimit = options.limitRecentToolCalls ?? 20;

  try {
    // Scope Containment: undefined coerces to the Global Scope sentinel via
    // toScope (the write-path rule), so an unlinked cwd shows Global Scope
    // rows only — never every scope at once.
    const { clause: projectClause, params: projectParams } = scopedNeutralClause(toScope(options.projectDir), "");
    // Per-scope Active Knowledge: omitted user is local owner, omitted run is
    // durable — never a wildcard. Skills stay global (per-Agent, not per-scope).
    const { clause: scopeClause, params: scopeParams } = scopeMatchClauses({
      userId: options.userId,
      runId: options.runId,
    });

    // 1. Skills (Global Scope: listed in every tree regardless of project).
    // Concrete project-tagged skill rows (e.g. `skill,/projects/a`) still
    // belong to their scope: apply the same project/user/run clauses so one
    // project's skills never leak into another project's tree.
    const skills = db
      .prepare(
        `SELECT * FROM episodes WHERE agent_name = ? AND source = 'skill' ${projectClause} ${scopeClause} ORDER BY id ASC`,
      )
      .all(agentName, ...projectParams, ...scopeParams) as Episode[];

    // 2. Active Knowledge (memory source, excluding superseded entries)
    // Archival-covered rows are historical the moment a consolidation covers
    // them — decay prunes them later, but the tree must not keep presenting
    // them as current knowledge until then.
    const activeKnowledge = db
      .prepare(
        `SELECT * FROM episodes
         WHERE agent_name = ? AND source = 'memory' ${projectClause} ${scopeClause}
           AND id NOT IN (SELECT supersedes FROM episodes WHERE agent_name = ? AND supersedes IS NOT NULL)
           AND archived_by IS NULL
         ORDER BY id ASC`,
      )
      .all(agentName, ...projectParams, ...scopeParams, agentName) as Episode[];

    // 3. Consolidated Milestones
    const consolidations = db
      .prepare(
        `SELECT * FROM episodes WHERE agent_name = ? AND source = 'consolidation' ${projectClause} ${scopeClause} ORDER BY id ASC`,
      )
      .all(agentName, ...projectParams, ...scopeParams) as Episode[];

    // 4. Recent Tool Operations
    const toolCalls = db
      .prepare(
        `SELECT * FROM episodes WHERE agent_name = ? AND source IN ('tool-call', 'action') ${projectClause} ${scopeClause} ORDER BY id DESC LIMIT ?`,
      )
      .all(agentName, ...projectParams, ...scopeParams, toolCallLimit) as Episode[];

    const lines: string[] = [];
    lines.push(`# Memory Tree: ${agentName}`);
    lines.push("");

    // Section 1: Skills
    lines.push("## 📦 Skills");
    if (skills.length === 0) {
      lines.push("_No skills recorded._");
    } else {
      for (const s of skills) {
        const tagStr = s.tags ? ` [${s.tags}]` : "";
        lines.push(`- **#${s.id}** (${s.created_at})${tagStr}: ${s.content}`);
      }
    }
    lines.push("");

    // Section 2: Active Knowledge
    lines.push("## 🧠 Active Knowledge");
    if (activeKnowledge.length === 0) {
      lines.push("_No active knowledge recorded._");
    } else {
      for (const k of activeKnowledge) {
        const tagStr = k.tags ? ` [${k.tags}]` : "";
        lines.push(`- **#${k.id}** (${k.created_at})${tagStr}: ${k.content}`);
      }
    }
    lines.push("");

    // Section 3: Consolidated Milestones
    lines.push("## 📜 Consolidated Milestones");
    if (consolidations.length === 0) {
      lines.push("_No consolidated milestones recorded._");
    } else {
      for (const c of consolidations) {
        const tagStr = c.tags ? ` [${c.tags}]` : "";
        lines.push(`- **#${c.id}** (${c.created_at})${tagStr}: ${c.content}`);
      }
    }
    lines.push("");

    // Section 4: Recent Tool Operations
    lines.push("## 🛠️ Recent Tool Operations");
    if (toolCalls.length === 0) {
      lines.push("_No recent tool operations recorded._");
    } else {
      for (const t of toolCalls) {
        const tagStr = t.tags ? ` [${t.tags}]` : "";
        lines.push(`- **#${t.id}** (${t.created_at})${tagStr}: ${t.content}`);
      }
    }

    return lines.join("\n");
  } finally {
    if (ownsDb) {
      db.close();
    }
  }
}
