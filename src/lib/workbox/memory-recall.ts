import { z } from "zod";
import { runHn } from "../hn/runner";
import { isUnknownCommandFamily } from "../hn/consumer";

/**
 * Memory recall and grep: read surfaces over Hubnot's signed memory streams.
 * The native envelope carries every result's content as untrusted inert
 * data (the envelope ships its own warning, which the tools forward).
 * Defaults apply the documented qualified-trust filter; recall accepts an
 * explicit untrusted opt-in per query.
 */

const resultsEnvelope = z.object({
  version: z.number(),
  warning: z.string().optional(),
  queryDigest: z.string(),
  matched: z.number(),
  returned: z.number(),
  truncated: z.boolean().optional(),
  memories: z.array(z.record(z.string(), z.unknown())),
  missingDependencies: z.array(z.unknown()).optional(),
});

export interface MemoryQuery {
  query?: string;
  kind?: string;
  includeUntrusted?: boolean;
}

export interface MemoryResults {
  matched: number;
  returned: number;
  truncated: boolean;
  memories: Array<Record<string, unknown>>;
  queryDigest: string;
  warning: string | null;
}

export type MemoryResult =
  | { ok: true; data: MemoryResults }
  | { ok: false; error: { code: "unsupported" | "unavailable"; message: string } };

async function runMemoryQuery(repoPath: string, args: string[]): Promise<MemoryResult> {
  try {
    const response = await runHn(repoPath, args, 15_000, { localRead: true, maxOutputBytes: 4 * 1024 * 1024 });
    if (response.exitCode === 0) {
      // Memory verbs answer with the raw result object, not the {ok,data}
      // envelope; accept both shapes so schema drift stays visible.
      const candidate = "ok" in response.envelope && (response.envelope as { ok?: boolean }).ok === true
        ? (response.envelope as { data: unknown }).data
        : response.envelope;
      const parsed = resultsEnvelope.safeParse(candidate);
      if (parsed.success) {
        return {
          ok: true,
          data: {
            matched: parsed.data.matched,
            returned: parsed.data.returned,
            truncated: parsed.data.truncated ?? false,
            memories: parsed.data.memories,
            queryDigest: parsed.data.queryDigest,
            warning: parsed.data.warning ?? null,
          },
        };
      }
      return { ok: false, error: { code: "unavailable", message: "Hubnot returned an invalid memory response." } };
    }
    if (response.envelope.error?.code === "prose_failure" && isUnknownCommandFamily(response.stderr, "memory")) {
      return { ok: false, error: { code: "unsupported", message: "Upgrade Hubnot to query memory." } };
    }
  } catch {
    // Native process failure reports consistently to both callers.
  }
  return { ok: false, error: { code: "unavailable", message: "Hubnot could not answer the memory query." } };
}

export function recallMemories(repoPath: string, query: MemoryQuery = {}): Promise<MemoryResult> {
  const args = ["memory", "recall", "--query", (query.query ?? "").slice(0, 512)];
  if (query.kind) args.push("--kind", query.kind);
  if (query.includeUntrusted) args.push("--include-untrusted");
  args.push("--json");
  return runMemoryQuery(repoPath, args);
}

export function grepMemories(repoPath: string, pattern: string, query: MemoryQuery & { ignoreCase?: boolean } = {}): Promise<MemoryResult> {
  const args = ["memory", "grep", "--json"];
  if (query.ignoreCase) args.push("-i");
  if (query.kind) args.push("--kind", query.kind);
  if (query.includeUntrusted) args.push("--include-untrusted");
  args.push(pattern.slice(0, 512));
  return runMemoryQuery(repoPath, args);
}
