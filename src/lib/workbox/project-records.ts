import { z } from "zod";
import { runHn } from "../hn/runner";
import { isUnknownCommandFamily } from "../hn/consumer";

/**
 * Hubnot project records: boards with typed custom fields and saved views,
 * plus their typed items (cards). This is a read surface over the native
 * `project` and `project-item` resource families via the generic resource
 * commands (`list`, `show`); mutations stay CLI-first.
 */

const resourcePage = z.object({
  items: z.array(z.record(z.string(), z.unknown())),
  snapshot: z.string(),
  next_cursor: z.string().optional(),
});

const recordEnvelope = z.object({
  id: z.string(),
  family: z.string(),
  creator: z.string(),
  heads: z.array(z.record(z.string(), z.unknown())),
  conflict: z.boolean(),
  state: z.record(z.string(), z.unknown()).nullable(),
});

export interface ResourcePage {
  items: Array<Record<string, unknown>>;
  snapshot: string;
  nextCursor: string | null;
}

export type ProjectRecordResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: "unsupported" | "unavailable"; message: string } };

async function runResourceRead(repoPath: string, args: string[]): Promise<ProjectRecordResult<ResourcePage>> {
  try {
    const response = await runHn(repoPath, args, 15_000, { localRead: true, maxOutputBytes: 8 * 1024 * 1024 });
    if (response.exitCode === 0 && response.envelope.ok) {
      const parsed = resourcePage.safeParse(response.envelope.data);
      if (!parsed.success) {
        return { ok: false, error: { code: "unavailable", message: "Hubnot returned an invalid resource page." } };
      }
      return { ok: true, data: { items: parsed.data.items, snapshot: parsed.data.snapshot, nextCursor: parsed.data.next_cursor ?? null } };
    }
    if (response.envelope.error?.code === "prose_failure" && isUnknownCommandFamily(response.stderr, "resource")) {
      return { ok: false, error: { code: "unsupported", message: "Upgrade Hubnot to read project records." } };
    }
  } catch {
    // Native process failure reports consistently to both callers.
  }
  return { ok: false, error: { code: "unavailable", message: "Hubnot could not read the resource family." } };
}

export function listProjectRecords(repoPath: string, limit = 50, cursor?: string): Promise<ProjectRecordResult<ResourcePage>> {
  const args = ["project", "list", "--limit", String(Math.min(Math.max(limit, 1), 200))];
  if (cursor) args.push("--cursor", cursor);
  args.push("--json");
  return runResourceRead(repoPath, args);
}

export function listProjectItems(repoPath: string, projectId: string, limit = 200, cursor?: string): Promise<ProjectRecordResult<ResourcePage>> {
  const args = ["project-item", "list", "--project", projectId, "--limit", String(Math.min(Math.max(limit, 1), 200))];
  if (cursor) args.push("--cursor", cursor);
  args.push("--json");
  return runResourceRead(repoPath, args);
}

export type ProjectRecordDetail =
  | { ok: true; data: { id: string; family: string; creator: string; heads: Array<Record<string, unknown>>; conflict: boolean; state: Record<string, unknown> | null } }
  | { ok: false; error: { code: "unsupported" | "unavailable"; message: string } };

export async function showProjectRecord(repoPath: string, recordId: string): Promise<ProjectRecordDetail> {
  try {
    const response = await runHn(repoPath, ["project", "show", recordId, "--json"], 15_000, { localRead: true, maxOutputBytes: 8 * 1024 * 1024 });
    if (response.exitCode === 0 && response.envelope.ok) {
      const parsed = recordEnvelope.safeParse(response.envelope.data);
      if (!parsed.success) return { ok: false, error: { code: "unavailable", message: "Hubnot returned an invalid project record." } };
      return { ok: true, data: parsed.data };
    }
    if (response.envelope.error?.code === "prose_failure" && isUnknownCommandFamily(response.stderr, "resource")) {
      return { ok: false, error: { code: "unsupported", message: "Upgrade Hubnot to read project records." } };
    }
  } catch {
    // Native process failure reports consistently to both callers.
  }
  return { ok: false, error: { code: "unavailable", message: "Hubnot could not read the project record." } };
}
