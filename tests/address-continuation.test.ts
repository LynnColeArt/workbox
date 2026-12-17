import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { readResource } from "../mcp/resources";
import { parseWorkboxAddress } from "../src/lib/workbox/address";
import { openDb } from "../src/lib/workbox/db";
import type { ExploreRead } from "../src/lib/workbox/explore";
import { readIssueDetail, readIssueList, type IssueDetails } from "../src/lib/workbox/issues";
import { getProject } from "../src/lib/workbox/queries";
import { indexProject } from "../src/lib/workbox/index";
import { listProposalLineages } from "../src/lib/workbox/proposal-detail";
import { workboxPageSize } from "../src/lib/workbox/list-settings";

const HN_PATH = process.env.WORKBOX_HN_BIN ?? "/nonexistent-hn";
const hn = resolve(HN_PATH);

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "workbox-address-continuation-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  const dbPath = join(root, "index.sqlite");
  const db = openDb(dbPath);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, "unused"), GIT_CONFIG_NOSYSTEM: "1" };
  const run = (bin: string, args: string[], input?: string) =>
    execFileSync(bin, args, { cwd: repo, env, input, encoding: "utf8", timeout: 10_000 });
  run("git", ["init", "-q", "-b", "main", "--object-format=sha1"]);
  run("git", ["config", "user.name", "Fixture Author"]);
  run("git", ["config", "user.email", "fixture@example.invalid"]);
  run("git", ["commit", "--allow-empty", "-qm", "Initial"]);
  db.prepare("INSERT INTO projects (id, name, repo_path) VALUES (?, ?, ?)").run("demo", "Demo", repo);
  return { db, dbPath, root, repo, run };
}

function nativeFixture(t: TestContext) {
  const data = fixture(t);
  for (const [key, value] of Object.entries({
    WORKBOX_DB_PATH: data.dbPath, WORKBOX_SETTINGS_PATH: join(data.root, "settings.json"),
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  writeFileSync(process.env.WORKBOX_SETTINGS_PATH!, JSON.stringify({ pageSize: 3 }));
  data.run(hn, ["init", "--name", "Pagination Fixture"]);
  function native<T>(args: string[], input?: unknown): T {
    const result = JSON.parse(data.run(hn, [...args, "--json"], input === undefined ? undefined : JSON.stringify(input)));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data as T;
  }
  return { ...data, native, project: getProject(data.db, "demo")! };
}

test("Explore resource snapshots replay the selection and report stale catalog changes", async t => {
  const { db } = fixture(t);
  const read = async (uri: string) => JSON.parse((await readResource(db, uri)).text) as ExploreRead;
  const base = "workbox://explore?q=demo&sort=alpha";
  const first = await read(base);
  assert.equal(first.stale, false);
  assert.deepEqual(first.projects.map(project => project.id), ["demo"]);
  assert.ok(first.snapshot);
  const uri = `${base}&${new URLSearchParams({ snapshot: first.snapshot })}`;
  const parsed = parseWorkboxAddress(uri);
  assert.ok(parsed.ok && parsed.target.kind === "explore");
  assert.equal(parsed.target.query.snapshot, first.snapshot);
  assert.equal(parsed.target.uri, uri);
  assert.equal(parsed.target.href, first.href);

  const replay = await read(uri);
  assert.equal(replay.stale, false);
  assert.equal(replay.snapshot, first.snapshot);
  assert.deepEqual(replay.selection, first.selection);
  assert.deepEqual(replay.projects, first.projects);

  db.prepare("UPDATE projects SET name = ? WHERE id = ?").run("Renamed", "demo");
  const stale = await read(uri);
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.projects, []);
  assert.notEqual(stale.snapshot, first.snapshot);
});

test("legacy and canonical issue resources continue signed comments at the native cursor", {
  skip: !existsSync(hn) && "Set WORKBOX_HN_BIN to a Hubnot binary",
  timeout: 90_000,
}, async t => {
  const { db, dbPath, run } = fixture(t);
  const oldDbPath = process.env.WORKBOX_DB_PATH;
  process.env.WORKBOX_DB_PATH = dbPath;
  t.after(() => {
    if (oldDbPath === undefined) delete process.env.WORKBOX_DB_PATH;
    else process.env.WORKBOX_DB_PATH = oldDbPath;
  });
  run(hn, ["init", "--name", "Issue Fixture"]);
  function native<T>(args: string[], input?: unknown): T {
    const result = JSON.parse(run(hn, [...args, "--json"], input === undefined ? undefined : JSON.stringify(input)));
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data as T;
  }
  const { actor } = native<{ actor: string }>(["identity", "show"]);
  const title = "Signed issue with two pages";
  const { issue_id: issueId } = native<{ issue_id: string }>(
    ["issue", "open", "--actor", actor, "--operation", "open", "--input", "-"],
    { title, body: "", status: "open", labels: [] },
  );
  db.prepare("INSERT INTO issues (project_id, issue_id, title, creator, number) VALUES (?, ?, ?, ?, ?)")
    .run("demo", issueId, title, actor, 1);
  const ids = new Set<string>();
  for (let i = 0; i < 51; i++) {
    const { event_id } = native<{ event_id: string }>([
      "issue", "comment", issueId, "--actor", actor, "--operation", `comment-${i}`, "--body", `Comment ${i}`,
    ]);
    ids.add(event_id);
  }
  assert.equal(ids.size, 51);
  const legacy = "workbox://project/demo/task/WP-1";
  const canonical = "workbox://project/demo/issues/1";
  const read = async (uri: string) => JSON.parse((await readResource(db, uri)).text) as IssueDetails;
  const first = await read(legacy);
  assert.equal(first.issueId, issueId);
  assert.equal(first.commentCount, 51);
  assert.equal(first.comments.length, workboxPageSize());
  assert.ok(first.nextCursor);

  const suffix = `?${new URLSearchParams({ cursor: first.nextCursor })}`;
  const parsed = parseWorkboxAddress(legacy + suffix);
  assert.ok(parsed.ok && parsed.target.kind === "issue");
  assert.equal(parsed.target.uri, canonical + suffix);
  assert.equal(parsed.target.href, `/p/demo/issue/1${suffix}`);
  const second = await read(parsed.target.uri);
  assert.deepEqual(await read(legacy + suffix), second);
  assert.equal(second.issueId, issueId);
  assert.equal(second.comments.length, Math.min(workboxPageSize(), 51 - first.comments.length));
  const comments = [...first.comments, ...second.comments];
  let page = second;
  while (page.nextCursor) {
    page = await read(`${canonical}?${new URLSearchParams({ cursor: page.nextCursor })}`);
    comments.push(...page.comments);
  }
  assert.equal(comments.length, 51);
  assert.deepEqual(new Set(comments.map(comment => comment.id)), ids);
});

test("issue list resources replay signed cursors with the browser's filters and configured page size", {
  skip: !existsSync(hn) && "Set WORKBOX_HN_BIN to a Hubnot binary",
}, async t => {
  const { db, native, project } = nativeFixture(t);
  const expected = new Set<string>();
  for (let i = 0; i < 9; i++) {
    const state = { title: `Matching issue ${i}`, body: "", status: i === 0 ? "closed" : "open", labels: [i === 1 ? "other" : "bug"] };
    const { issue_id: id } = native<{ issue_id: string }>(["issue", "open", "--input", "-"], state);
    if (i > 1) expected.add(id);
  }
  const read = async (uri: string) => JSON.parse((await readResource(db, uri)).text) as {
    items: Array<{ issueId: string; status: string }>; nextCursor: string | null; pageSize: number;
  };
  const defaults = await read("workbox://project/demo/issues");
  assert.equal(defaults.pageSize, 3);
  assert.ok(defaults.items.every(issue => issue.status === "open"));
  const query = new URLSearchParams({ q: "Matching", label: "bug", status: "open" });
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    if (cursor) query.set("cursor", cursor);
    const uri = `workbox://project/demo/issues?${query}`;
    const parsed = parseWorkboxAddress(uri);
    assert.ok(parsed.ok && parsed.target.kind === "issues");
    const browserQuery = new URL(parsed.target.href, "http://localhost").searchParams;
    const browser = await readIssueList(project, {
      action: "list", q: browserQuery.get("q")!, label: browserQuery.get("label")!,
      status: "open", cursor: browserQuery.get("cursor") ?? undefined, limit: workboxPageSize(),
    });
    assert.ok(browser.ok);
    const page = await read(uri);
    assert.deepEqual(page, browser.data);
    ids.push(...page.items.map(issue => issue.issueId));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(ids.length, expected.size);
  assert.deepEqual(new Set(ids), expected);
});

test("issue resources preserve independent comment and revision cursors with browser page sizes", {
  skip: !existsSync(hn) && "Set WORKBOX_HN_BIN to a Hubnot binary",
}, async t => {
  const { db, native, project } = nativeFixture(t);
  const state = { title: "History", body: "", status: "open", labels: [] };
  const { issue_id: id, event_id: opening } = native<{ issue_id: string; event_id: string }>(["issue", "open", "--input", "-"], state);
  db.prepare("INSERT INTO issues (project_id, issue_id, title, creator, number) VALUES (?, ?, ?, ?, ?)").run("demo", id, state.title, "fixture", 1);
  const ids = new Set([opening]);
  let head = opening;
  for (let i = 0; i < 7; i++) {
    const revision = native<{ event_id: string }>(["issue", "revise", id, "--expect", head, "--input", "-"], { ...state, body: `Revision ${i}` });
    head = revision.event_id;
    ids.add(head);
    native(["issue", "comment", id, "--body", `Comment ${i}`]);
  }
  const read = async (uri: string) => JSON.parse((await readResource(db, uri)).text) as IssueDetails;
  const first = await read("workbox://project/demo/issues/1");
  assert.equal(first.comments.length, 3);
  assert.equal(first.revisions.length, 3);
  assert.ok(first.nextCursor && first.nextRevisionCursor);
  const revisions = [...first.revisions];
  let revisionCursor: string | null = first.nextRevisionCursor;
  while (revisionCursor) {
    const query = new URLSearchParams({ cursor: first.nextCursor, revisionCursor });
    const parsed = parseWorkboxAddress(`workbox://project/demo/task/WP-1?${query}`);
    assert.ok(parsed.ok && parsed.target.kind === "issue");
    const browserQuery = new URL(parsed.target.href, "http://localhost").searchParams;
    const browser = await readIssueDetail(project, {
      action: "detail", issueId: 1, cursor: browserQuery.get("cursor")!,
      revisionCursor: browserQuery.get("revisionCursor")!, limit: workboxPageSize(),
    });
    assert.ok(browser.ok);
    const page = await read(parsed.target.uri);
    assert.deepEqual(page, browser.data);
    assert.equal(page.comments.length, 3);
    revisions.push(...page.revisions);
    revisionCursor = page.nextRevisionCursor;
  }
  assert.equal(revisions.length, ids.size);
  assert.deepEqual(new Set(revisions.map(revision => revision.id)), ids);
});

test("proposal list resources follow service-issued offsets on the same browser selection", {
  skip: !existsSync(hn) && "Set WORKBOX_HN_BIN to a Hubnot binary",
}, async t => {
  const { db, repo, run, native, project } = nativeFixture(t);
  const { actor } = native<{ actor: string }>(["identity", "show"]);
  mkdirSync(join(repo, ".hn"), { recursive: true });
  writeFileSync(join(repo, ".hn", "policy.json"), JSON.stringify({
    version: "hn.policy/0", maintainers: [actor],
    proposals: { requiredApprovals: 1, requiredAccepts: 1, trustedReviewers: [actor], allowAuthorApproval: true },
  }));
  run("git", ["add", ".hn/policy.json"]);
  run("git", ["commit", "-qm", "Commit proposal policy"]);
  const base = run("git", ["rev-parse", "HEAD"]).trim();
  run("git", ["switch", "-qc", "topic"]);
  run("git", ["commit", "--allow-empty", "-qm", "Proposal head"]);
  const head = run("git", ["rev-parse", "HEAD"]).trim();
  const ids = new Set<string>();
  for (let i = 0; i < 7; i++) {
    const { id } = native<{ id: string }>(["proposal", "publish", "--base", base, "--base-ref", "refs/heads/main",
      "--head", head, "--actor", actor, "--operation", `proposal-${i}`, "--title", `Proposal ${i}`]);
    ids.add(id);
  }
  indexProject(db, project);
  const seen: string[] = [];
  let offset: number | null = 0;
  do {
    const uri = `workbox://project/demo/proposals?offset=${offset}&hintOffset=0`;
    const parsed = parseWorkboxAddress(uri);
    assert.ok(parsed.ok && parsed.target.kind === "proposals");
    const query = new URL(parsed.target.href, "http://localhost").searchParams;
    const browser = await listProposalLineages(db, project, Number(query.get("offset")), undefined, Number(query.get("hintOffset")));
    const page = JSON.parse((await readResource(db, uri)).text) as typeof browser;
    assert.deepEqual(page, browser);
    seen.push(...page.candidates.map(candidate => candidate.id));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(seen.length, ids.size);
  assert.deepEqual(new Set(seen), ids);
});
