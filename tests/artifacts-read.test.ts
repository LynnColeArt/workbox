import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listArtifacts } from "../src/lib/workbox/artifacts";

function fakeHnScript(dir: string) {
  const path = join(dir, "hn");
  writeFileSync(path, "#!/bin/sh\necho 'unknown command \"artifact\"; run help' >&2\nexit 1\n");
  chmodSync(path, 0o755);
  return path;
}

test("artifact listing classifies binaries without the artifact family as unsupported", async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-artifact-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "empty-repo");
  execFileSync("git", ["init", "-qb", "main", cwd]);
  const previous = process.env.WORKBOX_HN_BIN;
  process.env.WORKBOX_HN_BIN = fakeHnScript(dir);
  t.after(() => {
    if (previous === undefined) delete process.env.WORKBOX_HN_BIN;
    else process.env.WORKBOX_HN_BIN = previous;
  });
  const result = await listArtifacts(cwd, { limit: 10 });
  assert.ok(!result.ok && result.error.code === "unsupported", JSON.stringify(result));
});

test("artifact list reads a real repository with an empty catalog", {
  skip: !process.env.WORKBOX_HN_BIN,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-artifact-clean-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = join(dir, "repo");
  execFileSync("git", ["init", "-qb", "main", repoPath]);
  execFileSync("git", ["commit", "--allow-empty", "-qm", "Seed"], { cwd: repoPath });
  execFileSync(process.env.WORKBOX_HN_BIN!, ["init", "--name", "Fixture"], { cwd: repoPath });
  const result = await listArtifacts(repoPath, { limit: 50 });
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(result.data.items, []);
  assert.equal(result.data.nextCursor, null);
});
