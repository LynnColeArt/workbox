import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { hasPullRequestSurface } from "../src/lib/workbox/project-surfaces";

test("pull-request surface tracks a GitHub remote, not the hubnot family", t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-pr-surface-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hubnotOnly = join(dir, "hubnot-only");
  execFileSync("git", ["init", "-qb", "main", hubnotOnly]);
  assert.equal(hasPullRequestSurface(hubnotOnly), false, "a hubnot-only repo carries no PR surface");

  const github = join(dir, "github");
  execFileSync("git", ["init", "-qb", "main", github]);
  execFileSync("git", ["remote", "add", "origin", "git@github.com:LynnColeArt/workbox.git"], { cwd: github });
  assert.equal(hasPullRequestSurface(github), true, "a GitHub remote opts the project into the migration-era PR view");

  const other = join(dir, "other");
  execFileSync("git", ["init", "-qb", "main", other]);
  execFileSync("git", ["remote", "add", "origin", "https://gitlab.com/x/y.git"], { cwd: other });
  assert.equal(hasPullRequestSurface(other), false, "other forges do not surface pull requests");
});
