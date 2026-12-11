import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { proposalBranchChoices, validateProposalChoice } from "../src/lib/workbox/proposal-branches";

test("proposal choices use exact local refs and refuse changes to the selected revision", async t => {
  const repo = mkdtempSync(join(tmpdir(), "workbox-branch-test-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: repo, env, encoding: "utf8",
  }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  const empty = await proposalBranchChoices(repo);
  assert.deepEqual(empty, { ok: true, data: { base: null, heads: [] } });
  git("commit", "--allow-empty", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  git("branch", "same-commit");
  git("switch", "-qc", "candidate");
  git("commit", "--allow-empty", "-qm", "Candidate");
  const head = git("rev-parse", "HEAD");
  assert.deepEqual(await proposalBranchChoices(repo), { ok: true, data: {
    base: { name: "main", commit: base },
    heads: [{ name: "candidate", commit: head }],
  } });
  assert.deepEqual(validateProposalChoice(repo, "candidate", { base, head }), { ok: true, data: { base, head } });
  git("switch", "-q", "main");
  git("branch", "-D", "candidate");
  const stale = validateProposalChoice(repo, "candidate", { base, head });
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "stale_base");
});
