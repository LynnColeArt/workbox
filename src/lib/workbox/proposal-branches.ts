import { z } from "zod";
import { collaborationError, nativeCollaboration } from "../hn/collaboration";
import { git } from "../hn/gitread";

export const proposalObjectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export type ProposalSelection = { base: string; head: string };
export type ProposalBranch = { name: string; commit: string };

const target = "refs/heads/main";
const capabilities = z.object({
  capabilities: z.object({ "native.proposal-publication": z.object({ version: z.literal(1) }) }),
});

export function proposalCommits(repo: string, name: string): ProposalSelection | undefined {
  const base = git(repo, ["show-ref", "--verify", "--hash", target]);
  const head = git(repo, ["show-ref", "--verify", "--hash", "refs/heads/" + name]);
  const values = z.object({ base: proposalObjectId, head: proposalObjectId }).safeParse({
    base: base.out.trim(), head: head.out.trim(),
  });
  return base.ok && head.ok && values.success ? values.data : undefined;
}

export function isProposalCandidate(repo: string, { base, head }: ProposalSelection): boolean {
  return base !== head && git(repo, ["merge-base", "--is-ancestor", base, head]).ok;
}

export async function proposalBranchChoices(repo: string) {
  const supported = await nativeCollaboration(repo, ["capabilities"], capabilities);
  if (!supported.ok) return collaborationError("native_unavailable", "This Hubnot version does not support signed proposal creation.");
  const refs = git(repo, ["for-each-ref", "--format=%(refname)%09%(objectname)", "refs/heads/"]);
  if (!refs.ok) return collaborationError("native_unavailable", "Local branches could not be read.");
  const branches = refs.out.split("\n").flatMap(line => {
    const [ref, commit] = line.split("\t");
    return ref.startsWith("refs/heads/") && proposalObjectId.safeParse(commit).success
      ? [{ name: ref.slice("refs/heads/".length), commit }]
      : [];
  });
  const base = branches.find(branch => branch.name === "main");
  return { ok: true as const, data: { base: base ?? null, heads: base
    ? branches.filter(branch => isProposalCandidate(repo, { base: base.commit, head: branch.commit }))
    : [] } };
}

export function validateProposalChoice(repo: string, branch: string, expected?: ProposalSelection) {
  const selection = proposalCommits(repo, branch);
  if (expected && (selection?.base !== expected.base || selection?.head !== expected.head)) {
    return collaborationError("stale_base", "A selected branch moved or was deleted. Refresh the branch choices before signing.");
  }
  if (!selection || !isProposalCandidate(repo, selection)) {
    return collaborationError("invalid_input", "Choose a local branch with changes descended from main.");
  }
  return { ok: true as const, data: selection };
}
