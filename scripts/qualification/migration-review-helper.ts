import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { openDb } from "../../src/lib/workbox/db.ts";

export async function verifyOfflinePullRequest(repo: string, root: string, base: string, head: string, artifacts: string,
  name: string, migrationsPath: string, sessionId: string) {
  const environment = { ...process.env, WORKBOX_DB_PATH: join(root, "offline-index.db"),
    WORKBOX_MIGRATIONS_PATH: migrationsPath, NEXT_TELEMETRY_DISABLED: "1" };
  using db = openDb(environment.WORKBOX_DB_PATH);
  db.prepare("INSERT INTO projects (id, repo_path, name) VALUES (?, ?, ?)").run(name, repo, "Offline imported fixture");
  const agent = async (tool: string, args: Record<string, string>) => {
    const child = spawn(process.execPath, ["--import", "tsx", "mcp/server.ts"], { env: environment, timeout: 10_000 });
    const closed = once(child, "close");
    const lines = createInterface({ input: child.stdout });
    child.stderr.resume();
    try {
      const output = new Promise<string>((ok, fail) => {
        lines.once("line", ok);
        lines.once("close", () => fail(new Error("MCP closed before replying")));
        child.once("error", fail);
        child.stdin.once("error", fail);
      });
      child.stdin.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: tool, arguments: { project: name, ...args } } }) + "\n");
      const reply = JSON.parse(await output).result;
      assert.ok(reply && !reply.isError);
      const data = JSON.parse(reply.content[0].text);
      assert.equal(data.ok, true);
      return data;
    } finally {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  };
  const sourceHistory = await agent("workbox_migration", { action: "inspect", session: sessionId });
  const conversations = sourceHistory.data.sourceConversations;
  assert.equal(conversations.length, 2);
  assert.ok(conversations.some((row: { kind: string; title?: string }) => row.kind === "issue" && row.title === "Offline fixture issue"));
  assert.ok(conversations.some((row: { kind: string; body?: string }) => row.kind === "comment" && row.body === "Imported issue reply"));
  const list = await agent("workbox_list_pull_requests", { status: "closed" });
  const item = list.data.requests.find((row: { title: string }) => row.title === "Offline fixture pull");
  assert.ok(item, "MCP did not return the imported PR");
  const detail = await agent("workbox_pull_request_detail", { localId: item.localId, file: "audit.txt" });
  for (const expected of [base, head, "Preserved inline review", "Imported pull request conversation", "reviewed"]) {
    assert.ok(JSON.stringify(detail).includes(expected), "MCP PR detail omitted " + expected);
  }
  const server = spawn(process.execPath, [resolve("node_modules/next/dist/bin/next"), "start", "--hostname", "127.0.0.1", "--port", "0"], { env: environment });
  const closed = once(server, "close");
  server.stderr.resume();
  try {
    const origin = await new Promise<string>((accept, reject) => {
      let output = "";
      const timer = setTimeout(() => reject(new Error("Workbox did not start")), 15_000);
      server.once("error", error => { clearTimeout(timer); reject(error); });
      server.once("exit", code => { clearTimeout(timer); reject(new Error("Workbox exited " + code)); });
      server.stdout.on("data", chunk => {
        output += chunk;
        const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (url && output.includes("Ready in")) { clearTimeout(timer); accept(url); }
      });
    });
    const require = createRequire(import.meta.url);
    const { chromium } = require(process.env.WORKBOX_PLAYWRIGHT_MODULE || "/opt/workbox/playwright-core");
    const browser = await chromium.launch({ executablePath: process.env.WORKBOX_CHROME_BIN || "/opt/chrome/chrome", headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
      const blocked: string[] = [];
      await page.route("**/*", async (route: { request(): { url(): string }; continue(): Promise<void>; abort(): Promise<void> }) => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        blocked.push(url.host);
        return route.abort();
      });
      const migrationPage = await page.goto(origin + "/p/" + name + "/settings/migrations");
      assert.equal(migrationPage?.status(), 200);
      await page.getByRole("button", { name: "Inspect " + sessionId }).click();
      const history = page.getByText("Preserved source issue conversations (2)", { exact: true });
      await history.focus();
      await page.keyboard.press("Enter");
      await page.getByText("Imported issue reply", { exact: true }).waitFor();
      await page.getByText("Offline fixture issue", { exact: true }).waitFor();
      await page.screenshot({path: join(artifacts, "offline-source-issues.png"), fullPage: true});
      const response = await page.goto(origin + "/p/" + name + "/pull-requests?status=closed");
      assert.equal(response?.status(), 200);
      const link = page.getByRole("link", { name: "Offline fixture pull" });
      await link.focus();
      await page.keyboard.press("Enter");
      await page.waitForURL("**/pull-requests/*");
      await page.getByRole("heading", { name: /Offline fixture pull/ }).waitFor();
      const pageText = await page.locator("#pr-description").locator("..").innerText();
      for (const text of ["Preserved inline review", "Imported pull request conversation"]) {
        assert.ok(pageText.includes(text), "Browser PR detail omitted " + text);
      }
      await page.screenshot({path: join(artifacts, "offline-pr-dark.png"), fullPage: true});
      const commits = page.getByRole("link", { name: /^Commits/ });
      await commits.focus();
      await page.keyboard.press("Enter");
      const commitPanel = page.getByRole("region", { name: "Commits and authors" });
      const commitText = await commitPanel.innerText();
      for (const oid of [base, head]) assert.ok(commitText.includes(oid), "Browser omitted " + oid);
      const files = page.getByRole("link", { name: /^Files changed/ });
      await files.focus();
      await page.keyboard.press("Enter");
      const filePanel = page.getByRole("region", { name: "Files changed" });
      const fileText = await filePanel.innerText();
      assert.match(fileText, /audit\.txt/);
      assert.match(fileText, /reviewed/);
      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({width: 390, height: 844});
      await page.screenshot({path: join(artifacts, "offline-pr-mobile.png"), fullPage: true});
      return { sourceHistory, list, detail, observed: { conversation: pageText, commits: commitText, files: fileText }, externalHostsBlocked: blocked, screenshots: ["offline-pr-dark.png", "offline-pr-mobile.png", "offline-source-issues.png"] };
    } finally {
      await browser.close();
    }
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await closed;
  }
}
