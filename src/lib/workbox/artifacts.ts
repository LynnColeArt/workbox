import { z } from "zod";
import { runHn } from "../hn/runner";
import { isUnknownCommandFamily } from "../hn/consumer";

/**
 * Artifacts are the native custom-data layer: a project publishes typed
 * record schemas and carries records across them. This read surface wraps
 * the native `artifact list|show` family. Artifacts are not indexed yet
 * (the index projection is a follow-up), so every read is a native read
 * under the same envelope discipline as the rest of the consumer surface.
 * Availability classifies like every other late family: an older binary
 * whose `artifact` command is unknown reads as unsupported.
 */

const protocolId = z.string().min(1).max(8192);

const recordView = z.object({
  id: protocolId,
  type_id: protocolId,
  shape: z.string().min(1).max(64),
  heads: z.array(z.record(z.string(), z.unknown())).default([]),
  conflict: z.boolean().default(false),
  state: z.record(z.string(), z.unknown()).optional(),
  diagnostics: z.array(z.record(z.string(), z.unknown())).default([]),
}).passthrough();

const listPage = z.object({
  items: z.array(recordView).max(200),
  next_cursor: z.string().nullable().optional(),
});

export type ArtifactShape = "document" | "list" | "ticket";

export interface ArtifactQuery {
  typeId?: string;
  shape?: ArtifactShape;
  limit?: number;
  cursor?: string;
}

export interface ArtifactView {
  id: string;
  typeId: string;
  shape: string;
  heads: Array<Record<string, unknown>>;
  conflict: boolean;
  state: Record<string, unknown> | null;
  diagnostics: Array<Record<string, unknown>>;
  extra: Record<string, unknown>;
}

export type ArtifactsResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: { code: "unsupported" | "unavailable"; message: string } };

function viewOf(entry: Record<string, unknown>): ArtifactView {
  return {
    id: entry.id as string,
    typeId: entry.type_id as string,
    shape: entry.shape as string,
    heads: (entry.heads as Array<Record<string, unknown>> | undefined) ?? [],
    conflict: (entry.conflict as boolean | undefined) ?? false,
    state: (entry.state as Record<string, unknown> | undefined) ?? null,
    diagnostics: (entry.diagnostics as Array<Record<string, unknown>> | undefined) ?? [],
    extra: entry,
  };
}

export async function listArtifacts(repoPath: string, query: ArtifactQuery = {}): Promise<ArtifactsResult<{ items: ArtifactView[]; nextCursor: string | null }>> {
  const args = ["artifact", "list"];
  if (query.typeId) args.push("--type", query.typeId);
  if (query.shape) args.push("--shape", query.shape);
  args.push("--limit", String(Math.min(Math.max(query.limit ?? 50, 1), 200)));
  if (query.cursor) args.push("--cursor", query.cursor);
  args.push("--json");
  try {
    const response = await runHn(repoPath, args, 10_000, { localRead: true, maxOutputBytes: 8 * 1024 * 1024 });
    if (response.exitCode === 0 && response.envelope.ok) {
      const parsed = listPage.safeParse(response.envelope.data);
      if (!parsed.success) return { ok: false, error: { code: "unavailable", message: "Hubnot returned an invalid artifact page." } };
      return { ok: true, data: { items: parsed.data.items.map(viewOf), nextCursor: parsed.data.next_cursor ?? null } };
    }
    if (response.envelope.error?.code === "prose_failure" && isUnknownCommandFamily(response.stderr, "artifact")) {
      return { ok: false, error: { code: "unsupported", message: "Upgrade Hubnot to read artifacts." } };
    }
  } catch {
    // Native process failure reports consistently to both callers.
  }
  return { ok: false, error: { code: "unavailable", message: "Hubnot could not list artifacts." } };
}

export async function showArtifact(repoPath: string, artifactId: string): Promise<ArtifactsResult<ArtifactView>> {
  try {
    const response = await runHn(repoPath, ["artifact", "show", artifactId, "--json"], 10_000, { localRead: true, maxOutputBytes: 8 * 1024 * 1024 });
    if (response.exitCode === 0 && response.envelope.ok) {
      const parsed = recordView.safeParse(response.envelope.data);
      if (!parsed.success) return { ok: false, error: { code: "unavailable", message: "Hubnot returned an invalid artifact record." } };
      return { ok: true, data: viewOf(parsed.data) };
    }
    if (response.envelope.error?.code === "prose_failure" && isUnknownCommandFamily(response.stderr, "artifact")) {
      return { ok: false, error: { code: "unsupported", message: "Upgrade Hubnot to read artifacts." } };
    }
  } catch {
    // Native process failure reports consistently to both callers.
  }
  return { ok: false, error: { code: "unavailable", message: "Hubnot could not read the artifact record." } };
}
