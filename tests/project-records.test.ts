import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listProjectItems, listProjectRecords, showProjectRecord } from "../src/lib/workbox/project-records";

function fixtureRepo(dir: string, name: string): string {
  const repoPath = join(dir, name);
  execFileSync("git", ["init", "-qb", "main", repoPath]);
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "Seed"], { cwd: repoPath });
  execFileSync(process.env.WORKBOX_HN_BIN!, ["init", "--name", name], { cwd: repoPath });
  return repoPath;
}

test("project records list, show typed state and carry items", {
  skip: !process.env.WORKBOX_HN_BIN,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-project-records-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = fixtureRepo(dir, "Boards");
  const hn = (...args: string[]) => execFileSync(process.env.WORKBOX_HN_BIN!, args, { cwd: repoPath, encoding: "utf8" });

  const opened = JSON.parse(hn("project", "open", "--title", "Triage board", "--json"));
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const recordId = opened.data.resource_id as string;

  const listed = await listProjectRecords(repoPath);
  assert.ok(listed.ok, JSON.stringify(listed));
  assert.equal(listed.data.items.length, 1);

  const shown = await showProjectRecord(repoPath, recordId);
  assert.ok(shown.ok, JSON.stringify(shown));
  assert.equal(shown.data.family, "project");
  assert.equal((shown.data.state as Record<string, unknown>).title, "Triage board");

  const card = JSON.parse(hn("project-item", "add", "--project", recordId,
    "--draft-title", "Anchor the recall surface", "--json"));
  assert.equal(card.ok, true, JSON.stringify(card));

  const items = await listProjectItems(repoPath, recordId);
  assert.ok(items.ok, JSON.stringify(items));
  assert.equal(items.data.items.length, 1);

  // Empty catalogs read honestly before any record exists.
  const other = fixtureRepo(dir, "Empty");
  const empty = await listProjectRecords(other);
  assert.ok(empty.ok && empty.data.items.length === 0, JSON.stringify(empty));
});
