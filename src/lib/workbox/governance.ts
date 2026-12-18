import { z } from "zod";
import { runHn } from "../hn/runner";
import { nativeCollaboration } from "../hn/collaboration";

/**
 * The governance surface: the complete `.hn/policy.json` schema (every
 * section is independently opt-in and absence never supplies default
 * rules), the active signer's roles, and the contribution queue state.
 *
 * Principles carried from the redesign contract: unknown policy keys ride
 * through instead of failing the parse, sections render present-or-absent,
 * and prose is never parsed for identity facts.
 */

const actorId = z.string().regex(/^[a-f0-9]{64}$/);

export const policySchema = z.object({
  version: z.literal("hn.policy/0"),
  maintainers: z.array(actorId).min(1),
  proposals: z.object({
    requiredApprovals: z.number().int().positive().optional(),
    requiredAccepts: z.number().int().positive().optional(),
    trustedReviewers: z.array(actorId).optional(),
    allowAuthorApproval: z.boolean().optional(),
    requireResolvedReviewThreads: z.boolean().optional(),
  }).passthrough().nullish(),
  pipelines: z.record(z.string(), z.object({
    requiredResults: z.number().int().positive().max(64).optional(),
    trustedRunners: z.array(actorId).default([]),
    requesters: z.array(actorId).default([]),
  }).passthrough()).nullish(),
  memory: z.object({
    trustedActors: z.array(actorId).default([]),
    trustedKinds: z.array(z.string()).default([]),
  }).passthrough().nullish(),
  protectedChecks: z.object({
    paths: z.array(z.string()).default([]),
    trustedReviewers: z.array(actorId).default([]),
    requiredApprovals: z.number().int().positive().optional(),
  }).passthrough().nullish(),
  automerge: z.object({
    rules: z.array(z.object({
      name: z.string().optional(),
      targetBranch: z.string().optional(),
      actors: z.array(z.string()).default([]),
      authors: z.array(z.string()).default([]),
      paths: z.array(z.string()).default([]),
    }).passthrough()).default([]),
  }).passthrough().nullish(),
  audits: z.object({
    scope: z.string().optional(),
    ruleOwners: z.array(actorId).default([]),
    requesters: z.array(actorId).default([]),
    executors: z.array(actorId).default([]),
  }).passthrough().nullish(),
  contributions: z.object({
    project: z.string().optional(),
    moderators: z.array(actorId).default([]),
    revokedModerators: z.array(actorId).default([]),
    baseline: z.array(z.unknown()).default([]),
    limits: z.unknown().optional(),
  }).passthrough().nullish(),
}).passthrough().nullish();

export type FullPolicy = z.infer<typeof policySchema> & Record<string, unknown>;

const sectionKeys = ["proposals", "pipelines", "memory", "protectedChecks", "automerge", "audits", "contributions"] as const;

export interface GovernanceSnapshot {
  commit: string;
  present: boolean;
  sections: Record<(typeof sectionKeys)[number], boolean>;
  maintainers: string[];
  policy: Record<string, unknown> | null;
}

export async function readGovernance(
  repoPath: string,
  commit: string,
  readPinnedBlob: (repoPath: string, sha: string, size: number | null, cap: number) => { unavailable: boolean; content: string | null },
  readPinnedTree: (repoPath: string, commit: string, path: string) => { entries: Array<{ name: string; sha: string; size: number | null; type: string; mode?: string }>; incomplete: boolean } | null,
  cap = 1024 * 1024,
): Promise<GovernanceSnapshot> {
  // The policy lives at .hn/policy.json in the reviewed tree; a root-level
  // policy.json is accepted as a legacy fallback.
  const hnTree = readPinnedTree(repoPath, commit, ".hn");
  const entry = hnTree?.entries.find(item => item.name === "policy.json" && item.type === "blob")
    ?? readPinnedTree(repoPath, commit, "")?.entries.find(item => item.name === "policy.json" && item.type === "blob");
  const snapshot: GovernanceSnapshot = {
    commit,
    present: false,
    sections: Object.fromEntries(sectionKeys.map(key => [key, false])) as GovernanceSnapshot["sections"],
    maintainers: [],
    policy: null,
  };
  if (!entry) return snapshot;
  const file = readPinnedBlob(repoPath, entry.sha, entry.size, cap);
  if (file.unavailable || !file.content) return snapshot;
  try {
    const parsed = JSON.parse(file.content) as Record<string, unknown>;
    const checked = policySchema.safeParse(parsed);
    snapshot.present = true;
    snapshot.policy = parsed;
    snapshot.maintainers = checked.success ? (checked.data?.maintainers ?? []) : [];
    for (const key of sectionKeys) {
      const section = parsed[key];
      snapshot.sections[key] = section !== undefined && section !== null
        && (typeof section !== "object" || Object.keys(section as object).length > 0);
    }
  } catch {
    // The invalid-policy state is reported as absent-but-present: the file
    // exists, so presence reflects the tree, not the parse.
    snapshot.present = true;
  }
  return snapshot;
}

const activeIdentitySchema = z.object({
  actor: actorId,
  name: z.string(),
  public_key: z.string().min(1),
});

/** The active machine identity via the sanctioned machine surface only. */
async function activeIdentity(repoPath: string): Promise<{ actor: string; name: string; publicKey: string } | null> {
  const identity = await nativeCollaboration(repoPath, ["identity", "show"], activeIdentitySchema);
  if (!identity.ok) return null;
  return { actor: identity.data.value.actor, name: identity.data.value.name, publicKey: identity.data.value.public_key };
}

export interface SignerRoles {
  active: { actor: string; name: string; publicKey: string } | null;
  roles: { maintainer: boolean; trustedReviewer: boolean; memoryTrusted: boolean };
}

export async function signerRoles(repoPath: string, policy: FullPolicy | null): Promise<SignerRoles> {
  const active = await activeIdentity(repoPath);
  if (!active) {
    return { active: null, roles: { maintainer: false, trustedReviewer: false, memoryTrusted: false } };
  }
  const maintainers = policy?.maintainers ?? [];
  const trustedReviewers = ((policy?.proposals as Record<string, unknown>)?.trustedReviewers as string[] | undefined) ?? [];
  const memoryTrusted = (((policy?.memory as Record<string, unknown>)?.trustedActors as string[] | undefined) ?? []).includes(active.actor);
  return {
    active,
    roles: {
      maintainer: maintainers.includes(active.actor),
      trustedReviewer: trustedReviewers.includes(active.actor),
      memoryTrusted,
    },
  };
}

export interface ContributionQueue {
  enabled: boolean;
  pending: Array<Record<string, unknown>>;
  raw: unknown;
}

/** Contributions read: an unconfigured queue is an empty state, not an error. */
export async function contributionQueue(repoPath: string): Promise<ContributionQueue> {
  const response = await runHn(repoPath, ["contribution", "pending", "--json"], 15_000, { localRead: true, maxOutputBytes: 8 * 1024 * 1024 });
  if (response.exitCode === 0 && response.envelope.ok) {
    const data = response.envelope.data as { items?: unknown[] } | null;
    const items = Array.isArray(data?.items) ? data.items : [];
    return { enabled: true, pending: items as Array<Record<string, unknown>>, raw: response.envelope.data };
  }
  // Hubnot classifies an unconfigured intake as a prose failure; treat it as
  // an empty queue state only when that is genuinely the message.
  const message = response.envelope.error?.message ?? response.stderr;
  if (/contributions disabled|no authority selected/i.test(message ?? "")) {
    return { enabled: false, pending: [], raw: message };
  }
  return { enabled: false, pending: [], raw: message ?? "contribution read unavailable" };
}

export async function identitySnapshot(repoPath: string): Promise<{ actor: string; name: string; publicKey: string } | null> {
  return activeIdentity(repoPath);
}
