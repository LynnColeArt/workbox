import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb } from "../src/lib/workbox/db";
import { ensureProject, indexProject } from "../src/lib/workbox/index";
import { getIssue, listIssues } from "../src/lib/workbox/queries";

test("issues project native criteria, relations and metadata through the index", {
  skip: !process.env.WORKBOX_HN_BIN,
}, async t => {
  const repoPath = mkdtempSync(join(tmpdir(), "workbox-issue-fidelity-"));
  t.after(() => rmSync(repoPath, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoPath, encoding: "utf8" }).trim();
  const hn = (...args: string[]) => execFileSync(process.env.WORKBOX_HN_BIN!, args, { cwd: repoPath, encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "Seed");
  hn("init", "--name", "Fixture");

  // Native law: relations carry kinds blocks/related/parent with full
  // event-id targets of existing issues; metadata keys are namespaced strings.
  const anchorReceipt = JSON.parse(hn("issue", "open", "--json", "Anchor issue"));
  const anchorId = (anchorReceipt.data?.value?.event_id ?? anchorReceipt.data?.event_id)
    ?? (JSON.parse(hn("issue", "list", "--details", "--json")).data?.items?.[0]?.id);
  assert.equal(typeof anchorId, "string", JSON.stringify(anchorReceipt));
  const state = {
    title: "Fidelity issue",
    body: "Carries native optional state.",
    status: "open",
    criteria: [{ id: "c1", text: "Criterion one" }, { id: "c2", text: "Criterion two" }],
    labels: ["native"],
    assignees: [],
    relations: [{ kind: "blocks", target: anchorId }],
    metadata: { "triage/priority": "high", "component/name": "projection" },
  };
  const statePath = join(repoPath, "fidelity-state.json");
  writeFileSync(statePath, JSON.stringify(state));
  const opened = JSON.parse(hn("issue", "open", "--input", statePath, "--json"));
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const project = { id: "fixture", repoPath, name: "Fixture", description: "" };
  using db = openDb(":memory:");
  ensureProject(db, project);
  indexProject(db, project);

  const fromList = listIssues(db, "fixture");
  assert.equal(fromList.length, 2);
  const row = fromList.find((issue) => issue.title === "Fidelity issue");
  assert.ok(row);
  assert.deepEqual(row.criteria, state.criteria);
  assert.deepEqual(row.relations, state.relations);
  assert.deepEqual(row.metadata, state.metadata);

  const detail = getIssue(db, "fixture", row.issueId);
  assert.ok(detail);
  assert.deepEqual(detail.criteria, state.criteria);
  assert.deepEqual(detail.relations, state.relations);
  assert.deepEqual(detail.metadata, state.metadata);

  // Re-index is idempotent: the same event chain never accumulates state twice.
  indexProject(db, project);
  assert.equal(listIssues(db, "fixture").length, 2);
  assert.deepEqual(getIssue(db, "fixture", row.issueId)?.metadata, state.metadata);
});
