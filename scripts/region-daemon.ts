import { resolve } from "node:path";
import { discoverProjects } from "../src/lib/workbox/discover";
import { openDataPlane } from "../src/lib/workbox/dataplane";

/**
 * The region-mode daemon: polls the workbox-owned queue plane and
 * re-indexes every discovered project idempotently. Scheduling authority
 * stays Hubnot's; the daemon only consumes and projects. With `--once`, it
 * performs a single pass and exits (the e2e contract).
 *
 * Usage: WORKBOX_MODE=region WORKBOX_REGION_ENDPOINT=http://127.0.0.1:9000
 *        WORKBOX_PROJECTS_ROOT=... node scripts/region-daemon.ts [--once] [--interval-ms 15000]
 */

const queueUrl = process.env.WORKBOX_REGION_QUEUE_URL;

/** One pass: drain anything waiting in the queue, then reindex every project. */
export async function tick(once = false, intervalMs = 15_000): Promise<void> {
  while (true) {
    const plane = await openDataPlane(process.env);
    const projects = discoverProjects();
    for (const project of projects) {
      const report = await plane.reindexProject({ id: project.id, name: project.name, description: "", repoPath: project.repoPath });
      console.log(`[region-daemon] ${project.id}: events=${report.events} issues=${report.issues} stored=${report.stored}`);
    }
    if (once) return;
    if (queueUrl) await drainQueue();
    await sleep(intervalMs);
  }
}

interface QueueWaiter {
  fetchImpl?: typeof fetch;
}

/** Drain one SQS receive-delete cycle on the workbox queue. */
export async function drainQueue(waitSeconds = 5, waiter: QueueWaiter = {}): Promise<number> {
  if (!queueUrl) return 0;
  const fetchImpl = waiter.fetchImpl ?? fetch;
  const origin = new URL(queueUrl).origin;
  const post = (body: URLSearchParams): Promise<Response> => fetchImpl(`${origin}/sqs/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const receive = await post(new URLSearchParams({ Action: "ReceiveMessage", QueueUrl: queueUrl, WaitTimeSeconds: String(waitSeconds) }));
  const xml = await receive.text();
  const bodies = [...xml.matchAll(/<Body>([^<]*)<\/Body>/g)].map((match) => decodeEntities(match[1]));
  const handles = [...xml.matchAll(/<ReceiptHandle>([^<]*)<\/ReceiptHandle>/g)].map((match) => decodeEntities(match[1]));
  for (const handle of handles) {
    await post(new URLSearchParams({ Action: "DeleteMessage", QueueUrl: queueUrl, ReceiptHandle: handle }));
  }
  return bodies.length;
}

function decodeEntities(value: string): string {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.url.replace(/^file:\/\//, "").split("?")[0]);
if (isMain) {
  tick(process.argv.includes("--once"), Number(process.argv.find((arg) => arg.startsWith("--interval-ms="))?.split("=")[1] ?? 15) * 1000)
    .catch((error) => {
      console.error(`[region-daemon] ${error.message}`);
      process.exitCode = 1;
    });
}
