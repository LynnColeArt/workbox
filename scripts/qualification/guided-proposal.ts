import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDb } from "../../src/lib/workbox/db.ts";

export async function qualifyGuidedProposal(artifacts: string) {
  const context = mkdtempSync(join(tmpdir(), "workbox-guided-"));
  const repo = join(context, "repo");
  const project = "guided-fixture";
  const title = "Guided exact candidate";
  const hn = process.env.WORKBOX_HN_BIN ?? "/usr/local/bin/hn";
  const env: NodeJS.ProcessEnv = { ...process.env, WORKBOX_DB_PATH: join(context, "index.sqlite"),
    WORKBOX_HN_BIN: hn, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    NEXT_TELEMETRY_DISABLED: "1" };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT$|PARAMETERS$|KEY_|VALUE_)/.test(key)) delete env[key];
  }
  const command = (binary: string, ...args: string[]) => execFileSync(binary, args, {
    cwd: repo, env, encoding: "utf8", timeout: 20_000,
  }).trim();
  const git = (...args: string[]) => command("git", ...args);
  const mcpTranscript: unknown[] = [];
  function mcp(tool: string, args: Record<string, unknown>, target = project) {
    const request = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { project: target, ...args } } };
    const output = execFileSync(process.execPath, ["--import", "tsx", "mcp/server.ts"], {
      env, input: JSON.stringify(request) + "\n", encoding: "utf8", timeout: 20_000,
    });
    const response = JSON.parse(output);
    mcpTranscript.push({request, response});
    assert.ok(response.result?.content?.[0]?.text, output);
    return JSON.parse(response.result.content[0].text);
  }

  try {
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Workbox qualification");
    git("config", "user.email", "workbox@example.invalid");
    command(hn, "init", "--name", "Workbox qualification");
    const identity = JSON.parse(command(hn, "identity", "show", "--json"));
    const actor = identity.data.actor;
    assert.match(actor, /^[0-9a-f]{64}$/);
    mkdirSync(join(repo, ".hn"), {recursive: true});
    writeFileSync(join(repo, ".hn", "policy.json"), JSON.stringify({version: "hn.policy/0", maintainers: [actor], proposals: {requiredApprovals: 0, requiredAccepts: 1, trustedReviewers: [], allowAuthorApproval: false}, pipelines: {}}));
    git("add", ".");
    git("commit", "-qm", "Base policy");
    const base = git("rev-parse", "HEAD");
    git("switch", "-qc", "topic");
    writeFileSync(join(repo, "example.txt"), "A candidate\n");
    git("add", ".");
    git("commit", "-qm", "Candidate change");
    const head = git("rev-parse", "HEAD");
    using db = openDb(env.WORKBOX_DB_PATH);
    db.prepare("INSERT INTO projects (id, repo_path, name) VALUES (?, ?, ?)").run(project, repo, "Guided proposal fixture");
    const chosen = mcp("workbox_proposal_branches", {branch: "topic", base, head});
    assert.equal(chosen.ok, true, JSON.stringify(chosen));
    assert.deepEqual(chosen.data, {base, head});

    const server = spawn(process.execPath, [resolve("node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "0"], {env});
    const closed = once(server, "close");
    let transcript = "";
    server.stderr.on("data", chunk => { transcript += chunk; });
    try {
      const origin = await new Promise<string>((accept, reject) => {
        const timer = setTimeout(() => reject(new Error("Workbox startup timed out\n" + transcript)), 20_000);
        server.once("error", error => { clearTimeout(timer); reject(error); });
        server.once("exit", code => { clearTimeout(timer); reject(new Error(`Workbox exited (${code})\n${transcript}`)); });
        server.stdout.on("data", chunk => {
          transcript += chunk;
          const url = transcript.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
          if (url && transcript.includes("Ready in")) { clearTimeout(timer); accept(url); }
        });
      });
      const require = createRequire(import.meta.url);
      const { chromium } = require(process.env.WORKBOX_PLAYWRIGHT_MODULE ?? "/opt/workbox/playwright-core");
      const browser = await chromium.launch({executablePath: process.env.WORKBOX_CHROME_BIN ?? "/opt/chrome/chrome", headless: true});
      try {
        const page = await browser.newPage({viewport: {width: 1280, height: 800}, colorScheme: "dark"});
        const openForm = async () => {
          const pageResponse = await page.goto(origin + "/p/" + project + "/proposals");
          assert.equal(pageResponse?.status(), 200);
          const start = page.getByRole("button", {name:"New proposal"});
          await start.focus();
          await page.keyboard.press("Enter");
          const dropdown = page.getByRole("combobox", {name:/Head branch/});
          await dropdown.focus();
          await page.keyboard.type("topic");
          assert.equal(await dropdown.inputValue(), "topic");
          await page.getByPlaceholder("Proposal title").fill(title);
          return dropdown;
        };
        await openForm();
        assert.ok((await page.getByText(/Head topic/).innerText()).includes(head));
        assert.ok((await page.getByText(/Target main/).innerText()).includes(base));
        mkdirSync(artifacts, {recursive: true});
        const selector = "guided-branch-selector.png";
        await page.screenshot({path: join(artifacts, selector)});
        const refSnapshot = () => git("for-each-ref", "--format=%(refname) %(objectname)", "refs/hn");
        const before = refSnapshot();
        git("commit", "--allow-empty", "-qm", "Moved candidate");
        const moved = git("rev-parse", "HEAD");
        await page.getByRole("button", {name:"Sign & open proposal"}).click();
        await page.getByText(/moved or was deleted/).waitFor();
        assert.equal(refSnapshot(), before);
        const stale = mcp("workbox_proposal_branches", {branch:"topic", base, head});
        assert.equal(stale.ok, false, JSON.stringify(stale));
        assert.equal(stale.error.code, "stale_base");
        await openForm();
        const signedResponse = page.waitForResponse((response: {url(): string; request(): {postData(): string | null}}) =>
          response.url().endsWith("/api/projects/" + project + "/proposals") &&
          JSON.parse(response.request().postData() ?? "{}").exact);
        await page.getByRole("button", {name:"Sign & open proposal"}).click();
        const signed = await signedResponse;
        assert.equal(signed.status(), 200);
        await page.waitForURL("**/proposals/**");
        const proposal = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
        assert.match(proposal, /^sha256:[0-9a-f]{64}$/);
        const status = JSON.parse(command(hn, "proposal", "status", proposal, "--json"));
        assert.equal(status.ok, true);
        const exact = JSON.stringify(status);
        for (const expected of [actor, base, moved, proposal, title]) assert.ok(exact.includes(expected), expected);
        assert.notEqual(refSnapshot(), before);
        const capabilities = JSON.parse(command(hn, "capabilities", "--json"));
        assert.equal(capabilities.data.capabilities["native.proposal-maintenance"]?.reject, true);
        await page.waitForURL((url: URL) => !url.searchParams.has("mode"));
        const exactMcp = mcp("workbox_proposal_status", {candidate: proposal, mode: "exact"});
        assert.equal(exactMcp.data.kind, "candidate", JSON.stringify(exactMcp));
        assert.equal(exactMcp.data.id, proposal);
        assert.equal(exactMcp.data.requested.candidate, proposal);
        const browserReason = "Independent browser rejection fixture";
        await page.getByRole("button", { name: "Reject revision" }).click();
        await page.getByLabel("Reason for rejecting this revision").fill(browserReason);
        await page.getByRole("button", { name: "Confirm rejection" }).click();
        await page.getByRole("list", { name:"Rejection reasons" }).getByText(browserReason).waitFor();
        const rejectedBrowser = JSON.parse(command(hn, "proposal", "status", proposal, "--json"));
        assert.ok(rejectedBrowser.data.decisions.rejected);
        assert.ok(rejectedBrowser.data.decisions.rejections.some((item: {reason: string}) => item.reason === browserReason));

        const second = JSON.parse(command(hn, "proposal", "publish", "--actor", actor, "--operation", randomUUID(),
          "--base-ref", "refs/heads/main", "--base", base, "--head", moved, "--title", "MCP rejection fixture", "--json")).data.id;
        const guest = join(context, "non-maintainer");
        git("clone", "-q", "--no-local", "--branch", "main", repo, guest);
        const outside = (binary: string, ...args: string[]) => execFileSync(binary, args, {
          cwd: guest, env, encoding: "utf8", timeout: 20_000,
        }).trim();
        outside("git", "fetch", "-q", repo, "+refs/hn/actors/*:refs/hn/actors/*", "+refs/hn/proposals/*:refs/hn/proposals/*");
        outside(hn, "init", "--name", "Non-maintainer");
        const outsider = JSON.parse(outside(hn, "identity", "show", "--json")).data.actor;
        assert.notEqual(outsider, actor);
        const deniedProject = project + "-denied";
        db.prepare("INSERT INTO projects (id, repo_path, name) VALUES (?, ?, ?)").run(deniedProject, guest, "Non-maintainer fixture");
        const refsOutside = () => outside("git", "for-each-ref", "--format=%(refname) %(objectname)", "refs/hn");
        const priorOutside = refsOutside();
        await page.goto(origin + "/p/" + deniedProject + "/proposals/" + encodeURIComponent(second));
        assert.equal(await page.getByRole("button", { name: "Reject revision" }).count(), 0);
        await page.getByText("A maintainer under this revision’s policy can accept, reject, or merge it.").waitFor();
        const denied = mcp("workbox_reject_proposal", {candidate: second, actor: outsider, reason: "Permission fixture", confirmed: true}, deniedProject);
        assert.equal(denied.ok, false);
        assert.equal(denied.error.code, "permission_denied", JSON.stringify(denied));
        assert.equal(refsOutside(), priorOutside);
        const accepted = mcp("workbox_reject_proposal", {candidate: second, actor, reason: "Independent MCP rejection fixture", confirmed: true});
        assert.equal(accepted.ok, true, JSON.stringify(accepted));
        assert.equal(accepted.data.subject, second);
        assert.equal(accepted.data.verdict, "reject");
        const rejectedMcp = JSON.parse(command(hn, "proposal", "status", second, "--json"));
        assert.ok(rejectedMcp.data.decisions.rejected);
        const mergeCandidate = JSON.parse(command(hn, "proposal", "publish", "--actor", actor, "--operation", randomUUID(),
          "--base-ref", "refs/heads/main", "--base", base, "--head", moved, "--title", "Exact disposition replay fixture", "--json")).data.id;
        git("switch", "-q", "main");
        const exactUrl = origin + "/p/" + project + "/proposals/" + encodeURIComponent(mergeCandidate);
        await page.goto(exactUrl);
        await page.getByRole("button", {name:"Accept revision"}).click();
        await page.getByText("Acceptance recorded.").waitFor();
        const beforeReplay = refSnapshot();
        const acceptance = mcp("workbox_accept_proposal", {candidate: mergeCandidate, actor, confirmed: true});
        assert.equal(acceptance.ok, true, JSON.stringify(acceptance));
        assert.equal(acceptance.data.subject, mergeCandidate);
        assert.equal(acceptance.data.verdict, "accept");
        assert.equal(refSnapshot(), beforeReplay);
        await page.getByRole("button", {name:"Merge revision"}).click();
        const mergeResponse = page.waitForResponse((response: {url(): string; request(): {postData(): string | null}}) =>
          response.url().endsWith("/maintain") && JSON.parse(response.request().postData() ?? "{}").action === "merge");
        await page.getByRole("button", {name:"Confirm merge"}).click();
        const merged = await mergeResponse;
        if (merged.status() !== 200) throw new Error("Browser merge failed: " + await merged.text());
        const afterMerge = refSnapshot();
        const integration = git("rev-parse", "refs/heads/main");
        const mergeReceipt = mcp("workbox_merge_proposal", {candidate: mergeCandidate, actor, confirmed: true,
          target: {branch: "main", commit: base}});
        assert.equal(mergeReceipt.ok, true, JSON.stringify(mergeReceipt));
        assert.equal(mergeReceipt.data.commit, integration);
        assert.equal(mergeReceipt.data.subject, mergeCandidate);
        assert.equal(refSnapshot(), afterMerge);
        assert.equal(git("rev-parse", integration + "^1"), base);
        assert.equal(git("rev-parse", integration + "^2"), moved);
        const projectUrl = origin + "/p/" + project;
        const issueTitle = "Keyboard-signed qualification issue";
        await page.goto(projectUrl + "/issues");
        const newIssue = page.getByText("New issue", {exact: true});
        await newIssue.focus();
        await page.keyboard.press("Enter");
        await page.getByRole("textbox", {name:"Title", exact:true}).fill(issueTitle);
        await page.getByRole("button", {name:"Sign and open issue"}).click();
        await page.waitForURL("**/issue/*");
        const issueId = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
        assert.match(issueId, /^sha256:[0-9a-f]{64}$/);
        const issue = mcp("workbox_issue_detail", {issueId});
        assert.equal(issue.ok, true);
        assert.ok(JSON.stringify(issue.data).includes(issueTitle));

        const threadTitle = "Keyboard-signed qualification discussion";
        await page.goto(projectUrl + "/discussions");
        const threadForm = page.locator("#new-discussion");
        await threadForm.getByRole("textbox", {name:"Title", exact:true}).fill(threadTitle);
        await threadForm.getByRole("textbox", {name:"Category", exact:true}).fill("qualification");
        await threadForm.getByRole("group", {name:"Body view"}).getByRole("button", {name:"Source"}).click();
        await threadForm.getByRole("textbox", {name:"Body", exact:true}).fill("Browser-origin signed discussion");
        await threadForm.getByRole("button", {name:"Start discussion"}).click();
        await page.waitForURL("**/discussions/*");
        const discussionId = decodeURIComponent(new URL(page.url()).pathname.split("/").at(-1) ?? "");
        assert.match(discussionId, /^sha256:[0-9a-f]{64}$/);
        const thread = mcp("workbox_discussion_detail", {discussionId});
        assert.equal(thread.ok, true);
        assert.ok(JSON.stringify(thread.data).includes("Browser-origin signed discussion"));
        const reply = mcp("workbox_reply_discussion", {discussionId, actor, operationId: randomUUID(), body: "Signed MCP reply"});
        assert.equal(reply.ok, true, JSON.stringify(reply));
        await page.reload();
        await page.getByRole("paragraph").filter({hasText: /^Signed MCP reply$/}).waitFor();
        const discussionScreenshot = "collaboration-discussion.png";
        await page.screenshot({path: join(artifacts, discussionScreenshot)});
        return {identity, capabilities, base, head, moved, proposal, status, exactMcp, rejectedBrowser, rejectedMcp,
          acceptance, mergeReceipt, issue, thread, reply, mcpTranscript, staleWrites: 0,
          screenshots: [selector, discussionScreenshot].map(file => ({
            file, sha256: createHash("sha256").update(readFileSync(join(artifacts, file))).digest("hex"),
          }))};
      } finally {
        await browser.close();
      }
    } finally {
      if (server.exitCode === null && server.signalCode === null) server.kill();
      await closed;
    }
  } finally {
    rmSync(context, {recursive: true, force: true});
  }
}
