import { openDb } from "./db";
import { ensureProject, indexProject } from "./index";
import { getIssue, getProject, issueComments, listIssues, listProjects, recentActivity, type IssueDetail, type IssueListItem, type ProjectSummary } from "./queries";
import { readMemories } from "./memories";
import type { DataPlane, FeedEntryLike, IssueCommentRow, MemoryPageLike, MemoryRowLike, ReindexReport } from "./dataplane";

/**
 * The local driver: the current behavior, one call deep. Every method is a
 * thin async facade over the existing synchronous read model so Phase 2's
 * acceptance gate is "the suites pass unmodified through the seam".
 */

export class LocalDataPlane implements DataPlane {
  listProjects(): Promise<ProjectSummary[]> {
    using db = openDb();
    return Promise.resolve(listProjects(db));
  }

  async getProject(projectId: string): Promise<ProjectSummary | null> {
    using db = openDb();
    return getProject(db, projectId);
  }

  async ensureProject(project: { id: string; name: string; description: string; repoPath: string }): Promise<void> {
    using db = openDb();
    ensureProject(db, project);
  }

  async reindexProject(project: { id: string; name: string; description: string; repoPath: string }): Promise<ReindexReport> {
    using db = openDb();
    ensureProject(db, project);
    const outcome = indexProject(db, project);
    return {
      projectId: project.id,
      events: outcome.events,
      issues: outcome.issues,
      stored: outcome.events,
      wiped: false,
    };
  }

  async wipe(): Promise<void> {
    throw new Error("The local driver's index is a filesystem SQLite file; wipe it by deleting .workbox/index.db and re-indexing.");
  }

  listIssues(projectId: string): Promise<IssueListItem[]> {
    using db = openDb();
    return Promise.resolve(listIssues(db, projectId));
  }

  async getIssue(projectId: string, issueId: string): Promise<IssueDetail | null> {
    using db = openDb();
    return getIssue(db, projectId, issueId);
  }

  issueComments(projectId: string, issueId: string): Promise<IssueCommentRow[]> {
    using db = openDb();
    return Promise.resolve(issueComments(db, projectId, issueId).map(({ eventId, actor, body, timestamp }) => ({
      eventId, actor, body, timestamp,
    })));
  }

  listMemories(projectId: string, page: number): Promise<MemoryPageLike> {
    using db = openDb();
    const result = readMemories(db, projectId, page);
    return Promise.resolve({
      items: result.items as unknown as MemoryRowLike[],
      page: result.page, pageSize: result.pageSize, total: result.total, totalPages: result.totalPages,
    });
  }

  listActivity(projectId: string, limit: number): Promise<FeedEntryLike[]> {
    using db = openDb();
    const rows = recentActivity(db, limit, projectId);
    return Promise.resolve(rows.map((row) => ({
      eventId: row.eventId, projectId: row.projectId, projectName: row.projectName,
      kind: row.kind, actorName: row.actorName, summary: row.summary,
      timestamp: row.timestamp, verified: row.verified,
    })));
  }
}
