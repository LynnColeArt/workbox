import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout } from "node:timers/promises";

import { createRequire } from "node:module";
import { openDb } from "../src/lib/workbox/db";

const enabled = process.env.WORKBOX_ADDRESS_HANDLER_TEST === "1";
const directory = mkdtempSync(join(tmpdir(), "workbox-address-web-"));
const dbPath = join(directory, "index.sqlite");
let server: ChildProcess;
let origin = "";
let output = "";

before(async () => {
  if (!enabled) return;
  // Run npm run build before this suite. Port 0 keeps the fixture separate from
  // any running Workbox instance and lets the OS choose a free loopback port.
  server = spawn(
    process.execPath,
    [resolve("node_modules/next/dist/bin/next"), "start", "-H", "127.0.0.1", "-p", "0"],
    {
      env: { ...process.env, WORKBOX_DB_PATH: dbPath },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  server.stdout?.on("data", (chunk) => {
    output += chunk.toString();
    origin = output.match(/Local:\s+(http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? "";
  });
  server.stderr?.on("data", (chunk) => { output += chunk.toString(); });

  for (let attempt = 0; attempt < 150; attempt++) {
    if (server.exitCode !== null) break;
    if (origin) {
      try {
        await fetch(`${origin}/favicon.ico`, { signal: AbortSignal.timeout(1000) });
        return;
      } catch {
        // The listening socket can be reported before Next is ready.
      }
    }
    await setTimeout(100);
  }
  assert.fail(`Workbox fixture server did not start:\n${output}`);
});

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  rmSync(directory, { recursive: true, force: true });
});

test("readiness responds without a body or database and cannot be cached", { skip: !enabled }, async () => {
  const response = await fetch(`${origin}/api/address-handler`, {
    method: "HEAD",
    redirect: "manual",
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("workbox-address-handler"), "1");
  assert.match(response.headers.get("cache-control") ?? "", /(?:^|,)\s*no-store(?:,|$)/);
  assert.equal(await response.text(), "");
  assert.equal(existsSync(dbPath), false);
});

test("the protocol handoff and Open address form reach the same repository", {
  skip: !enabled, timeout: 45_000,
}, async t => {
  const repo = join(directory, "firewalker");
  const git = (...args: string[]) => execFileSync("git", args, {
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(directory, "unused") },
  });
  git("init", "-q", "-b", "main", repo);
  writeFileSync(join(repo, "firewalker-fixture.txt"), "test");
  git("-C", repo, "add", ".");
  git("-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "Fixture");
  const db = openDb(dbPath);
  db.prepare("INSERT INTO projects (id, name, repo_path) VALUES (?, ?, ?)").run("firewalker", "Firewalker", repo);
  db.close();

  const { chromium } = createRequire(import.meta.url)(process.env.WORKBOX_PLAYWRIGHT_MODULE ?? "playwright-core");
  const browser = await chromium.launch({ executablePath: process.env.WORKBOX_CHROME_BIN });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const address = "workbox://projects/firewalker/";
  for (const handoff of [true, false]) {
    if (handoff) {
      await page.goto(origin + "/open?address=" + encodeURIComponent(address));
    } else {
      await page.goto(origin + "/open");
      await page.locator('#open-address').fill(address);
      await page.locator('#open-address').press('Enter');
    }
    await page.waitForURL(origin + "/p/firewalker/code", { timeout: 10_000 });
    await page.getByText("firewalker-fixture.txt", { exact: true }).first().waitFor({ timeout: 8_000 });
  }
});
