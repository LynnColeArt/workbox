import { openDb } from "./db";
import { ensureProject, indexProject } from "./index";
import type { IndexOutcome } from "./db";
import { projectSummaryColumns, issueNativeState, type IssueDetail, type IssueListItem, type ProjectSummary } from "./queries";
import { workboxPageSize } from "./list-settings";
import {
  deleteTable, ensureTable, listTableNames, putRow, queryRows, sortKeyForNumber,
  type RegionEndpoint,
} from "../region/ddb";
import type { DataPlane, FeedEntryLike, IssueCommentRow, MemoryPageLike, ReindexReport } from "./dataplane";

/**
 * The region driver: the same projection engine running on a disposable
 * in-memory SQLite read model, whose rows ship to Region127 DynamoDB tables.
 * The tables are the durable-but-rebuildable projection: wiping and
 * rebuilding is a supported operation, never an authority claim.
 *
 * Rows ship verbatim from the SQLite tables, so every read can reconstruct
 * exactly the shapes the local driver returns; consumers cannot tell the
 * drivers apart. Comment counts ride the drained issue rows (computed where
 * the local model joins them).
 */

export interface RegionTables {
  projects: string;
  events: string;
  issues: string;
  comments: string;
  memories: string;
  activity: string;
}

export const REGION_TABLES: RegionTables = {
  projects: "wb_projects",
  events: "wb_events",
  issues: "wb_issues",
  comments: "wb_issue_comments",
  memories: "wb_memories",
  activity: "wb_activity",
};

const tableKeys = { hash: "pk", range: "sk" };

function safePayload(json: string | undefined): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export class RegionDataPlane implements DataPlane {
  constructor(readonly region: RegionEndpoint, readonly tables: RegionTables = REGION_TABLES) {}

  async ensureTables(): Promise<void> {
    for (const name of Object.values(this.tables)) await ensureTable(this.region, name, tableKeys);
  }

  async wipe(): Promise<void> {
    const existing = new Set(await listTableNames(this.region));
    for (const table of Object.values(this.tables)) {
      if (existing.has(table)) await deleteTable(this.region, table);
    }
  }

  async ensureProject(project: { id: string; name: string; description: string; repoPath: string }): Promise<void> {
    using db = openDb(":memory:");
    ensureProject(db, project);
    await this.ensureTables();
    const summary = db.prepare(`SELECT ${projectSummaryColumns} FROM projects p LEFT JOIN project_meta m ON m.id = p.id WHERE p.id = ?`)
      .get(project.id) as Record<string, string | null> | undefined;
    if (summary) {
      await putRow(this.region, this.tables.projects, { pk: "registry", sk: project.id, payload: JSON.stringify(summary) });
    }
  }

  async listProjects(): Promise<ProjectSummary[]> {
    const registry = await queryRows(this.region, this.tables.projects, { hash: "pk", hashValue: "registry" });
    const meta = await queryRows(this.region, this.tables.projects, { hash: "pk", hashValue: "meta:" });
    const curated = new Map<string, Record<string, unknown>>();
    for (const row of meta) {
      const payload = safePayload(row.payload);
      if (payload) curated.set(String(payload.id ?? row.sk.slice("meta:".length)), payload);
    }
    const out: ProjectSummary[] = [];
    for (const row of registry) {
      const payload = safePayload(row.payload);
      if (!payload || typeof payload.id !== "string" || typeof payload.repoPath !== "string") continue;
      const base: ProjectSummary = {
        id: payload.id,
        repoPath: payload.repoPath,
        name: typeof payload.name === "string" ? payload.name : payload.id,
        description: typeof payload.description === "string" ? payload.description : "",
      };
      const c = curated.get(base.id);
      if (c) {
        if (typeof c.name === "string" && c.name) base.name = c.name;
        if (c.description_curated === 1 && typeof c.description === "string") base.description = c.description;
      }
      out.push(base);
    }
    return out.sort((a, b) => `${a.name}:${a.id}`.localeCompare(`${b.name}:${b.id}`));
  }

  async getProject(projectId: string): Promise<ProjectSummary | null> {
    return (await this.listProjects()).find((p) => p.id === projectId) ?? null;
  }

  async reindexProject(project: { id: string; name: string; description: string; repoPath: string }): Promise<ReindexReport> {
    await this.ensureTables();
    // The projection engine runs unchanged on a disposable in-memory store;
    // its rows ship verbatim, so drivers never fork the logic.
    using db = openDb(":memory:");
    ensureProject(db, project);
    const outcome: IndexOutcome = indexProject(db, project);
    const stored = await this.drain(db, project.id);
    return { projectId: project.id, events: outcome.events, issues: outcome.issues, stored, wiped: false };
  }

  private async drain(db: import("node:sqlite").DatabaseSync, projectId: string): Promise<number> {
    let stored = 0;
    const summary = db.prepare(`SELECT ${projectSummaryColumns} FROM projects p LEFT JOIN project_meta m ON m.id = p.id WHERE p.id = ?`)
      .get(projectId) as Record<string, string | null> | undefined;
    if (summary) {
      await putRow(this.region, this.tables.projects, { pk: "registry", sk: projectId, payload: JSON.stringify(summary) });
    }
    for (const row of db.prepare("SELECT * FROM project_meta WHERE id = ?").all(projectId) as Array<Record<string, string | number>>) {
      await putRow(this.region, this.tables.projects, { pk: "meta:", sk: `${projectId}:${String(row.id)}`, payload: JSON.stringify(row) });
      stored += 1;
    }
    for (const row of db.prepare("SELECT * FROM events WHERE project_id = ?").all(projectId) as Array<Record<string, string | number>>) {
      await putRow(this.region, this.tables.events, { pk: projectId, sk: String(row.event_id), payload: JSON.stringify(row) });
      stored += 1;
    }
    const commentCount = new Map<string, number>();
    for (const row of db.prepare("SELECT issue_id, COUNT(*) AS count FROM issue_comments WHERE project_id = ? GROUP BY issue_id")
      .all(projectId) as Array<{ issue_id: string; count: number }>) {
      commentCount.set(row.issue_id, row.count);
    }
    const issues = db.prepare("SELECT * FROM issues WHERE project_id = ?").all(projectId) as Array<Record<string, string | number>>;
    for (const row of issues) {
      const issueId = String(row.issue_id);
      await putRow(this.region, this.tables.issues, {
        pk: projectId,
        sk: sortKeyForNumber(row.number === undefined || row.number === null ? null : Number(row.number), issueId),
        payload: JSON.stringify({ ...row, comment_count: commentCount.get(issueId) ?? 0 }),
      });
      stored += 1;
      for (const comment of db.prepare("SELECT * FROM issue_comments WHERE project_id = ? AND issue_id = ?")
        .all(projectId, issueId) as Array<Record<string, string | number>>) {
        await putRow(this.region, this.tables.comments, { pk: `${projectId}:${issueId}`, sk: String(comment.event_id), payload: JSON.stringify(comment) });
        stored += 1;
      }
    }
    const memoryRows = db
      .prepare(`SELECT m.*, COALESCE(a.display_name, substr(m.actor, 1, 12)) AS actor_name
                FROM memories m LEFT JOIN actors a ON a.project_id = m.project_id AND a.fingerprint = m.actor
                WHERE m.project_id = ?`).all(projectId) as Array<Record<string, string | number>>;
    for (const row of memoryRows) {
      await putRow(this.region, this.tables.memories, {
        pk: projectId,
        sk: `${String(row.timestamp ?? "0000")}:${String(row.memory_id)}`,
        payload: JSON.stringify(row),
      });
      stored += 1;
    }
    const activityRows = db
      .prepare(`SELECT a.*, p.name AS project_name
                FROM activity a JOIN projects p ON p.id = a.project_id
                JOIN events e ON e.project_id = a.project_id AND e.event_id = a.event_id AND e.verified = 1
                WHERE a.project_id = ?`).all(projectId) as Array<Record<string, string | number>>;
    for (const row of activityRows) {
      await putRow(this.region, this.tables.activity, {
        pk: projectId,
        sk: `${String(row.timestamp ?? "0000").slice(0, 26).padEnd(26, " ")}:${String(row.event_id)}`,
        payload: JSON.stringify(row),
      });
      stored += 1;
    }
    return stored;
  }

  async listIssues(projectId: string): Promise<IssueListItem[]> {
    const rows = await queryRows(this.region, this.tables.issues, { hash: "pk", hashValue: projectId });
    return rows
      .map((row) => ({ sk: row.sk, payload: safePayload(row.payload) }))
      .filter((entry): entry is { sk: string; payload: Record<string, unknown> } =>
        entry.payload !== null && typeof entry.payload.issue_id === "string")
      .sort((a, b) => a.sk.localeCompare(b.sk))
      .map(({ sk, payload }) => ({
        issueId: String(payload.issue_id),
        number: asNumberOrNull(payload.number),
        title: String(payload.title),
        status: String(payload.status),
        creator: String(payload.creator),
        createdAt: asTextOrNull(payload.created_at),
        updatedAt: asTextOrNull(payload.updated_at),
        conflict: Number(payload.conflict ?? 0),
        comments: Number(payload.comment_count ?? 0),
        ...issueNativeState(asRawJsonColumns(payload)),
        order: sk,
      }));
  }

  async getIssue(projectId: string, issueId: string): Promise<IssueDetail | null> {
    const rows = await queryRows(this.region, this.tables.issues, { hash: "pk", hashValue: projectId });
    const entry = rows
      .map((row) => ({ payload: safePayload(row.payload) }))
      .find((entry): entry is { payload: Record<string, unknown> } =>
        entry.payload !== null && String(entry.payload.issue_id) === issueId);
    if (!entry) return null;
    const payload = entry.payload;
    const columns = asRawJsonColumns(payload);
    return {
      issueId,
      number: asNumberOrNull(payload.number),
      title: String(payload.title),
      status: String(payload.status),
      creator: String(payload.creator),
      createdAt: asTextOrNull(payload.created_at),
      updatedAt: asTextOrNull(payload.updated_at),
      conflict: Number(payload.conflict ?? 0),
      body: String(payload.body ?? ""),
      labels: parseStringArray(columns.labels_json),
      assignees: parseStringArray(columns.assignees_json),
      ...issueNativeState(columns),
    };
  }

  async issueComments(projectId: string, issueId: string): Promise<IssueCommentRow[]> {
    const rows = await queryRows(this.region, this.tables.comments, { hash: "pk", hashValue: `${projectId}:${issueId}` });
    return rows
      .map((row) => safePayload(row.payload))
      .filter((payload): payload is Record<string, unknown> => payload !== null)
      .map((payload) => ({
        eventId: String(payload.event_id),
        actor: String(payload.actor),
        body: String(payload.body),
        timestamp: asTextOrNull(payload.timestamp),
      }));
  }

  async listMemories(projectId: string, page: number): Promise<MemoryPageLike> {
    const pageSize = workboxPageSize();
    const rows = await queryRows(this.region, this.tables.memories, { hash: "pk", hashValue: projectId });
    const items = rows
      .map((row) => safePayload(row.payload))
      .filter((payload): payload is Record<string, unknown> => payload !== null && Number(payload.verified) === 1)
      .sort((a, b) => String(b.timestamp ?? "").localeCompare(String(a.timestamp ?? "")))
      .map((payload) => ({
        memory_id: String(payload.memory_id),
        actor: String(payload.actor),
        stream: String(payload.stream ?? ""),
        sequence: asTextOrNull(payload.sequence),
        timestamp: asTextOrNull(payload.timestamp),
        kind: String(payload.kind),
        content: String(payload.content),
        anchor_commit: asTextOrNull(payload.anchor_commit),
        applicability: asTextOrNull(payload.applicability),
        handoff_json: asTextOrNull(payload.handoff_json),
        verified: Number(payload.verified ?? 0),
        actorName: String(payload.actor_name ?? String(payload.actor).slice(0, 12)),
      }));
    const totalPages = Math.ceil(items.length / pageSize);
    const safePage = Number.isSafeInteger(page) && page > 0 ? Math.min(page, Math.max(1, totalPages)) : 1;
    return {
      items: items.slice((safePage - 1) * pageSize, safePage * pageSize),
      page: safePage, pageSize, total: items.length, totalPages,
    };
  }

  async listActivity(projectId: string, limit: number): Promise<FeedEntryLike[]> {
    const rows = await queryRows(this.region, this.tables.activity, { hash: "pk", hashValue: projectId, reverse: true });
    return rows.slice(0, Math.max(0, limit))
      .map((row) => safePayload(row.payload))
      .filter((payload): payload is Record<string, unknown> => payload !== null)
      .map((payload) => ({
        eventId: String(payload.event_id),
        projectId: String(payload.project_id ?? projectId),
        projectName: String(payload.project_name ?? ""),
        kind: String(payload.kind),
        actorName: String(payload.actor_name ?? ""),
        summary: String(payload.summary ?? ""),
        timestamp: asTextOrNull(payload.timestamp),
        verified: true,
      }));
  }
}

function asTextOrNull(value: unknown): string | null {
  return value === null || value === undefined || value === "" ? null : String(value);
}

/** Region rows store the raw SQLite columns verbatim; the JSON columns ride as strings. */
function asRawJsonColumns(row: Record<string, unknown>): { labels_json: string; assignees_json: string; criteria_json: string; relations_json: string; metadata_json: string } {
  return {
    labels_json: String(row.labels_json ?? "[]"),
    assignees_json: String(row.assignees_json ?? "[]"),
    criteria_json: String(row.criteria_json ?? "[]"),
    relations_json: String(row.relations_json ?? "[]"),
    metadata_json: String(row.metadata_json ?? "{}"),
  };
}

function asNumberOrNull(value: unknown): number | null {
  return value === null || value === undefined || value === "" ? null : Number(value);
}

function parseStringArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) && parsed.every((x): x is string => typeof x === "string") ? parsed : [];
  } catch {
    return [];
  }
}
