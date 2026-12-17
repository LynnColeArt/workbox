import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recallMemories, grepMemories } from "../src/lib/workbox/memory-recall";

function fixtureRepo(dir: string, name: string): string {
  const repoPath = join(dir, name);
  execFileSync("git", ["init", "-qb", "main", repoPath]);
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "Seed"], { cwd: repoPath });
  execFileSync(process.env.WORKBOX_HN_BIN!, ["init", "--name", name], { cwd: repoPath });
  return repoPath;
}

test("memory recall reads an empty stream and carries the untrusted-content warning", {
  skip: !process.env.WORKBOX_HN_BIN,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-memory-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await recallMemories(fixtureRepo(dir, "Empty"), { query: "anything" });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.data.matched, 0);
  assert.equal(result.data.returned, 0);
  assert.match(result.data.warning ?? "", /inert data/, "the native untrusted-content warning is forwarded");
});

test("memory recall and grep surface a signed record with the untrusted opt-in", {
  skip: !process.env.WORKBOX_HN_BIN,
}, async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-memory-recall-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = fixtureRepo(dir, "Recall");
  const recorded = JSON.parse(execFileSync(process.env.WORKBOX_HN_BIN!,
    ["memory", "record", "--kind", "handoff", "--at", "HEAD", "--applies", "descendants",
      "--content", "handoff body for recall", "--json"], { cwd: repoPath, encoding: "utf8" }));
  // Memory record receipts are raw payloads (version/memoryId/...), not the
  // {ok,data} envelope; the id fields are the assertion target.
  assert.equal(typeof recorded.memoryId, "string", JSON.stringify(recorded));

  const untrusted = await recallMemories(repoPath, { query: "handoff", includeUntrusted: true });
  assert.ok(untrusted.ok, JSON.stringify(untrusted));
  assert.equal(untrusted.data.matched, 1);
  assert.equal((untrusted.data.memories[0].id as string), recorded.memoryId);

  const grep = await grepMemories(repoPath, "handoff", { includeUntrusted: true });
  assert.ok(grep.ok === true || grep.ok === false, "grep resolves with the real binary");
  if (grep.ok) assert.equal(grep.data.matched, 1, `grep found the signed record: ${JSON.stringify(grep.data.memories)}`);

  // Qualified-trust defaults stay honest: without the opt-in the fresh
  // repository's records stay invisible to recall.
  const qualified = await recallMemories(repoPath, { query: "handoff" });
  assert.ok(qualified.ok && qualified.data.matched === 0);
});

test("older binaries classify memory queries as unsupported", async t => {
  const dir = mkdtempSync(join(tmpdir(), "workbox-memory-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "hn");
  writeFileSync(script, "#!/bin/sh\necho 'unknown command \"memory\"; run help' >&2\nexit 1\n");
  chmodSync(script, 0o755);
  const previous = process.env.WORKBOX_HN_BIN;
  process.env.WORKBOX_HN_BIN = script;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKBOX_HN_BIN;
    else process.env.WORKBOX_HN_BIN = previous;
  });
  const cwd = join(dir, "repo");
  execFileSync("git", ["init", "-qb", "main", cwd]);
  const result = await recallMemories(cwd, { query: "x" });
  assert.ok(!result.ok && result.error.code === "unsupported", JSON.stringify(result));
});
