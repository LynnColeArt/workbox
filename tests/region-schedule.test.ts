import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { drainQueue, installSchedule, scheduleState, uninstallSchedule } from "../scripts/region-daemon";

/**
 * The scheduling loop e2e: requires a live Region127 gateway
 * (WORKBOX_REGION_ENDPOINT). Installs the daemon rule at rate(1 minute),
 * waits for the daemon's own long-polls to drive Region127's lazy scheduler,
 * asserts exactly the Scheduled Event shape the loop depends on, then
 * removes the rule and verifies it is gone.
 */

const gateway = process.env.WORKBOX_REGION_ENDPOINT;

test("the daemon's schedule delivers Scheduled Events to its queue through its own polls", {
  skip: gateway ? false : "Set WORKBOX_REGION_ENDPOINT to a live Region127 gateway.",
} as { skip: boolean | string }, async t => {
  await uninstallSchedule(); // start from a clean rule state
  const ruleArn = await installSchedule("rate(1 minute)");
  t.after(async () => { await uninstallSchedule(); });
  assert.match(ruleArn, /arn:aws:events:us-east-1:000000000000:rule\/(?:[^/]+\/)?workbox-region-daemon/);

  const dir = mkdtempSync(join(tmpdir(), "workbox-region-sched-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repoPath = join(dir, "repo");
  execFileSync("git", ["init", "-qb", "main", repoPath]);
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
    "commit", "--allow-empty", "-qm", "Seed"], { cwd: repoPath });

  // The daemon's ReceiveMessage is an exclusive request, so it tickles
  // Region127's per-minute scheduler scan by itself.
  let delivered: string | null = null;
  for (let attempt = 0; attempt < 6 && !delivered; attempt++) {
    const result = await drainQueue(20);
    delivered = result.bodies.find((body) => {
      try {
        const event = JSON.parse(body) as { "detail-type"?: string; source?: string; account?: string; resources?: string[] };
        return event["detail-type"] === "Scheduled Event" && event.source === "aws.events"
          && (event.resources ?? []).some((resource) => resource.includes("workbox-region-daemon"));
      } catch {
        return false;
      }
    }) ?? null;
  }
  assert.ok(delivered, "no Scheduled Event reached the workbox queue within six long-poll cycles");
  const parsed = JSON.parse(delivered) as { account?: string };
  assert.equal(parsed.account, "000000000000", "the envelope account matches the rule owner, like the ARN it cites");

  assert.ok((await scheduleState()) !== null, "DescribeRule sees the installed rule after delivery");
  await uninstallSchedule();
  assert.equal(await scheduleState(), null, "the rule is gone after uninstall");
});
