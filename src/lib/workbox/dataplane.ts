import type { IssueDetail, IssueListItem, ProjectSummary } from "./queries";

/**
 * The data-plane seam: the contract the app, MCP server and indexer use for
 * the rebuildable read model and the discovery surface, independent of where
 * the projection lives (local SQLite today, Region127 services in region
 * mode). `WORKBOX_MODE` selects the driver; `openDataPlane` fails closed on
 * unknown modes.
 *
 * Drivers never narrow this interface for their own convenience, and shared
 * projection logic stays in the projection modules - the region driver
 * reuses the same projection engine, it does not fork it.
 */

export interface ReindexReport {
  projectId: string;
  events: number;
  issues: number;
  stored: number;
  wiped: boolean;
}

export interface IssueCommentRow {
  eventId: string;
  actor: string;
  body: string;
  timestamp: string | null;
}

/** The memory projection row, as the local read model serves it. */
export interface MemoryRowLike {
  memory_id: string;
  actor: string;
  stream: string;
  sequence: string | null;
  timestamp: string | null;
  kind: string;
  content: string;
  anchor_commit: string | null;
  applicability: string | null;
  handoff_json: string | null;
  verified: number;
  actorName: string;
}

export interface MemoryPageLike {
  items: MemoryRowLike[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface FeedEntryLike {
  eventId: string;
  projectId: string;
  projectName: string;
  kind: string;
  actorName: string;
  summary: string;
  timestamp: string | null;
  verified: boolean;
}

export interface DataPlane {
  listProjects(): Promise<ProjectSummary[]>;
  getProject(projectId: string): Promise<ProjectSummary | null>;
  ensureProject(project: { id: string; name: string; description: string; repoPath: string }): Promise<void>;
  reindexProject(project: { id: string; name: string; description: string; repoPath: string }): Promise<ReindexReport>;
  wipe(): Promise<void>;
  listIssues(projectId: string): Promise<IssueListItem[]>;
  getIssue(projectId: string, issueId: string): Promise<IssueDetail | null>;
  issueComments(projectId: string, issueId: string): Promise<IssueCommentRow[]>;
  listMemories(projectId: string, page: number): Promise<MemoryPageLike>;
  listActivity(projectId: string, limit: number): Promise<FeedEntryLike[]>;
}

export type DataPlaneMode = "local" | "region";

export async function openDataPlane(env: Record<string, string | undefined>): Promise<DataPlane> {
  const mode = env.WORKBOX_MODE === undefined || env.WORKBOX_MODE === "" ? "local" : env.WORKBOX_MODE;
  if (mode === "local") {
    const driver = await import("./dataplane-local");
    return new driver.LocalDataPlane();
  }
  if (mode === "region") {
    const endpoint = env.WORKBOX_REGION_ENDPOINT;
    if (!endpoint) {
      throw new Error("WORKBOX_REGION_ENDPOINT is required in region mode: point it at the Region127 (or AWS) gateway.");
    }
    const driver = await import("./dataplane-region");
    return new driver.RegionDataPlane({ endpoint });
  }
  throw new Error(`WORKBOX_MODE '${mode}' is not a driver: use local or region.`);
}
