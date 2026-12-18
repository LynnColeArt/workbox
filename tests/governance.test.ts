import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readGovernance, contributionQueue, signerRoles } from "../src/lib/workbox/governance";
import { readPinnedTree, readPinnedBlob, resolveCodeRevision } from "../src/lib/workbox/repo";

const allSections = {
  version: "hn.policy/0",
  maintainers: [],
  proposals: { requiredApprovals: 1, requiredAccepts: 1, trustedReviewers: [], allowAuthorApproval: false },
  pipelines: { build: { requiredResults: 1, trustedRunners: [] } },
  memory: { trustedActors: [], trustedKinds: ["handoff"] },
  protectedChecks: { paths: [".hn/policy.json"], trustedReviewers: [], requiredApprovals: 1 },
  automerge: { rules: [{ name: "docs", targetBranch: "refs/heads/main", authors: [], paths: ["docs/*.md"] }] },
  audits: { scope: "full", ruleOwners: [], requesters: [], executors: [] },
  contributions: { moderators: [], baseline: [], limits: {} },
} as const;

function fixtureRepo(dir: string, name: string): string {
  const repoPath = join(dir, name);
  execFileSync("git", ["init", "-qb", "main", repoPath]);
  execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@x.invalid", "commit", "--allow-empty", "-qm", "Seed"],
    { cwd: repoPath });
  execFileSync(process.env.WORKBOX_HN_BIN!, ["init", "--name", name], { cwd: repoPath });
  return repoPath;
}

const pinnedRead = (repoPath: string, sha: string, size: number | null, cap: number) =>
  readPinnedBlob(repoPath, sha, size, cap);

test("governance reads every policy section and the active signer roles", {
  skip: !process.env.WORKBOX_HN_BIN,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-governance-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = fixtureRepo(dir, "Governed");
  const identity = JSON.parse(execFileSync(process.env.WORKBOX_HN_BIN!, ["identity", "show", "--json"],
    { cwd: repoPath, encoding: "utf8" }));
  const actor = identity.data.actor as string;
  assert.match(actor, /^[a-f0-9]{64}$/);

  const policy = JSON.parse(JSON.stringify(allSections)) as { -readonly [K in keyof typeof allSections]: unknown };
  (policy.maintainers as string[]).push(actor);
  mkdirSync(join(repoPath, ".hn"));
  writeFileSync(join(repoPath, ".hn", "policy.json"), JSON.stringify(policy, null, 2));
  execFileSync("git", ["add", ".hn/policy.json"], { cwd: repoPath });
  execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@x.invalid", "commit", "-qm", "Policy"], { cwd: repoPath });

  const revision = resolveCodeRevision(repoPath);
  assert.ok(revision);
  const snapshot = await readGovernance(repoPath, revision!.commit, pinnedRead,
    (repoPath, commit, path) => readPinnedTree(repoPath, commit, path));
  assert.ok(snapshot.present);
  assert.deepEqual(snapshot.maintainers, [actor]);
  for (const key of ["proposals", "pipelines", "memory", "protectedChecks", "automerge", "audits", "contributions"]) {
    assert.equal(snapshot.sections[key as keyof typeof snapshot.sections], true, `section ${key}`);
  }
  assert.equal((snapshot.policy as Record<string, unknown>).version, "hn.policy/0");

  const roles = await signerRoles(repoPath, snapshot.policy as never);
  assert.ok(roles.active !== null);
  assert.equal(roles.active!.actor, actor);
  assert.equal(roles.roles.maintainer, true, "the fixture signer authored itself as maintainer");
  assert.equal(roles.roles.memoryTrusted, false, "no memory trust without trustedActors");
});

test("absent and unconfigured governance states read honestly", {
  skip: !process.env.WORKBOX_HN_BIN,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-governance-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = fixtureRepo(dir, "Ungoverned");

  const revision = resolveCodeRevision(repoPath);
  assert.ok(revision);
  const snapshot = await readGovernance(repoPath, revision!.commit, pinnedRead,
    (repoPath, commit, path) => readPinnedTree(repoPath, commit, path));
  assert.equal(snapshot.present, false, "no policy file means no policy");
  assert.equal(snapshot.maintainers.length, 0);

  const roles = await signerRoles(repoPath, null);
  assert.equal(roles.roles.maintainer, false);

  const queue = await contributionQueue(repoPath);
  assert.equal(queue.enabled, false, "an unconfigured intake is a state, not an error");
  assert.deepEqual(queue.pending, []);
});
