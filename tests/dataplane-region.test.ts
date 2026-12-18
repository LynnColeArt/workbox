import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDataPlane } from "../src/lib/workbox/dataplane";

/**
 * Region e2e: requires a live Region127 (or compatible) gateway with
 * WORKBOX_REGION_ENDPOINT set; skips quietly otherwise, so the standard
 * suite never depends on a running emulator.
 */

const e2e = process.env.WORKBOX_REGION_ENDPOINT;

function fixtureRepo(dir: string, name: string): string {
  const repoPath = join(dir, name);
  execFileSync("git", ["init", "-qb", "main", repoPath]);
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "Seed"], { cwd: repoPath });
  execFileSync(process.env.WORKBOX_HN_BIN!, ["init", "--name", name], { cwd: repoPath });
  return repoPath;
}

test("region driver projects through the seam, reads identically and survives wipe-and-rebuild", {
  skip: e2e ? false : "Set WORKBOX_REGION_ENDPOINT to a live Region127 gateway.",
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-region-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = fixtureRepo(dir, "Fixture");
  const statePath = join(repoPath, "state.json");
  const state = {
    title: "Native fidelity issue", body: "Region projection.", status: "open",
    criteria: [{ id: "c1", text: "Criterion" }], labels: [], assignees: [],
    relations: [], metadata: { "triage/priority": "high" },
  };
  writeFileSync(statePath, JSON.stringify(state));
  execFileSync(process.env.WORKBOX_HN_BIN!, ["issue", "open", "--json", "Plain issue"], { cwd: repoPath });
  const opened = JSON.parse(execFileSync(process.env.WORKBOX_HN_BIN!,
    ["issue", "open", "--input", statePath, "--json"], { cwd: repoPath, encoding: "utf8" }));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  execFileSync(process.env.WORKBOX_HN_BIN!,
    ["memory", "record", "--kind", "handoff", "--at", "HEAD", "--applies", "descendants",
      "--content", "region e2e handoff body"], { cwd: repoPath, encoding: "utf8" });

  const plane = await openDataPlane({ WORKBOX_MODE: "region", WORKBOX_REGION_ENDPOINT: e2e });
  const project = { id: "region-fixture", name: "Region Fixture", description: "", repoPath };
  await plane.wipe();
  await plane.ensureProject(project);
  const first = await plane.reindexProject(project);
  assert.ok(first.stored > 0, "region projection stored rows");

  const issues = await plane.listIssues(project.id);
  const byTitle = issues.find((row) => row.title === "Native fidelity issue");
  assert.ok(byTitle, JSON.stringify(issues));
  assert.deepEqual(byTitle.criteria, state.criteria);
  assert.deepEqual(byTitle.metadata, state.metadata);
  const detail = await plane.getIssue(project.id, byTitle.issueId);
  assert.ok(detail && detail.body === state.body);

  // Memories and activity ride the region model with the same shapes.
  const memories = await plane.listMemories(project.id, 1);
  const handoff = memories.items.find((row) => row.memory_id !== undefined
    && String(row.content).includes("region e2e handoff"));
  assert.ok(handoff, JSON.stringify(memories.items));
  assert.equal(handoff!.kind, "handoff");
  assert.equal(handoff!.verified, 1);
  const activity = await plane.listActivity(project.id, 20);
  assert.ok(activity.length >= 1, JSON.stringify(activity));
  assert.ok(activity.every((row) => row.projectId === project.id));
  assert.ok(activity.some((row) => row.kind.startsWith("issue.")));

  // Wipe-and-rebuild: delete the tables, project again, expect identical reads.
  await plane.wipe();
  await plane.ensureProject(project);
  const second = await plane.reindexProject(project);
  assert.equal(second.events, first.events, "the projection is deterministic");
  const rebuilt = await plane.listIssues(project.id);
  assert.deepEqual(
    rebuilt.find((row) => row.title === "Native fidelity issue")?.metadata,
    byTitle.metadata,
    "reads after a wipe-and-rebuild match the pre-wipe projection",
  );
});

test("openDataPlane fails closed on unknown modes and missing endpoints", async () => {
  await assert.rejects(async () => {
    await openDataPlane({ WORKBOX_MODE: "aurora" });
  }, /WORKBOX_MODE 'aurora' is not a driver/);
  await assert.rejects(async () => {
    await openDataPlane({ WORKBOX_MODE: "region" });
  }, /WORKBOX_REGION_ENDPOINT is required/);
});

test("region discovery merges curation like the local model", {
  skip: e2e ? false : "Set WORKBOX_REGION_ENDPOINT to a live Region127 gateway.",
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-region-parity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = fixtureRepo(dir, "Parity");
  const plane = await openDataPlane({ WORKBOX_MODE: "region", WORKBOX_REGION_ENDPOINT: e2e });
  await plane.ensureProject({ id: "parity", name: "Parity", description: "", repoPath });
  const listed = await plane.listProjects();
  assert.equal(listed.find((p) => p.id === "parity")?.name, "Parity");
});
