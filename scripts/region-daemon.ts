import { resolve } from "node:path";
import { discoverProjects } from "../src/lib/workbox/discover";
import { openDataPlane } from "../src/lib/workbox/dataplane";
import { deleteScheduleRule, installScheduleRule, describeScheduleRule } from "../src/lib/region/events";

/**
 * The region-mode daemon: polls the workbox-owned queue plane and
 * re-indexes every discovered project idempotently. Its schedule lives as a
 * Rule on the default EventBridge bus with the workbox queue as the sole
 * target, so Region127's lazy scheduler and the daemon's own exclusive SQS
 * long-polls form the whole loop. Scheduling authority stays Hubnot's; the
 * daemon only consumes and projects.
 *
 *   WORKBOX_MODE=region WORKBOX_REGION_ENDPOINT=http://127.0.0.1:9000
 *   WORKBOX_PROJECTS_ROOT=... WORKBOX_REGION_QUEUE_URL=...
 *   node scripts/region-daemon.ts [--once] [--interval-ms 15000]
 *                                 [--install-schedule [rate(15 minutes)] | --uninstall-schedule]
 */

const queueUrl = process.env.WORKBOX_REGION_QUEUE_URL;
const daemonEndpoint = process.env.WORKBOX_REGION_ENDPOINT;
const RULE_NAME = "workbox-region-daemon";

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

/** Create the workbox queue if absent and return its full queue URL. */
export async function ensureWorkboxQueue(queueName = "workbox-daemons"): Promise<string> {
  if (!daemonEndpoint) throw new Error("WORKBOX_REGION_ENDPOINT is required to install the schedule.");
  const sqsPost = (body: URLSearchParams): Promise<Response> => fetch(`${daemonEndpoint.replace(/\/+$/, "")}/sqs/`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const created = await sqsPost(new URLSearchParams({ Action: "CreateQueue", QueueName: queueName }));
  const createdXml = await created.text();
  const createdUrl = /<QueueUrl>([^<]*)<\/QueueUrl>/.exec(createdXml)?.[1];
  if (createdUrl) return createdUrl;
  const looked = await sqsPost(new URLSearchParams({ Action: "GetQueueUrl", QueueName: queueName }));
  const lookedXml = await looked.text();
  const lookedUrl = /<QueueUrl>([^<]*)<\/QueueUrl>/.exec(lookedXml)?.[1];
  if (!lookedUrl) throw new Error(`Queue ${queueName} could not be created or found.`);
  return lookedUrl;
}

/** Install the daemon's schedule rule: one re-index pass per schedule tick. */
export async function installSchedule(scheduleExpression = "rate(15 minutes)"): Promise<string> {
  if (!daemonEndpoint) throw new Error("WORKBOX_REGION_ENDPOINT is required to install the schedule.");
  const queue = queueUrl ?? await ensureWorkboxQueue();
  const queueName = queue.split("/").pop() ?? "workbox-daemons";
  const arn = `arn:aws:sqs:us-east-1:000000000000:${queueName}`;
  const ruleArn = await installScheduleRule(
    { endpoint: daemonEndpoint },
    { scheduleExpression, queueArn: arn, ruleName: RULE_NAME, busName: "default" },
  );
  console.log(`[region-daemon] installed ${RULE_NAME}: ${scheduleExpression} -> ${queue}`);
  return ruleArn;
}

/** Remove the daemon's schedule rule (the queue itself stays). */
export async function uninstallSchedule(): Promise<void> {
  if (!daemonEndpoint) throw new Error("WORKBOX_REGION_ENDPOINT is required.");
  try {
    await deleteScheduleRule({ endpoint: daemonEndpoint }, "default", RULE_NAME);
  } catch (error) {
    if (!(error instanceof Error) || !/ResourceNotFound/i.test(error.message)) throw error;
  }
}

/** Inspect the installed schedule, or null when absent. */
export async function scheduleState(): Promise<unknown | null> {
  if (!daemonEndpoint) throw new Error("WORKBOX_REGION_ENDPOINT is required.");
  try {
    return await describeScheduleRule({ endpoint: daemonEndpoint }, "default", RULE_NAME) ?? null;
  } catch {
    return null;
  }
}

interface DrainResult {
  count: number;
  bodies: string[];
}

/** Drain one SQS receive-delete cycle on the workbox queue; returns the bodies. */
export async function drainQueue(waitSeconds = 5, fetchImpl: typeof fetch = fetch): Promise<DrainResult> {
  if (!queueUrl) return { count: 0, bodies: [] };
  const origin = new URL(queueUrl).origin;
  const post = async (body: URLSearchParams): Promise<string> => {
    const response = await fetchImpl(`${origin}/sqs/`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    return response.text();
  };
  const received = await post(new URLSearchParams({ Action: "ReceiveMessage", QueueUrl: queueUrl, WaitTimeSeconds: String(waitSeconds) }));
  const bodies = [...received.matchAll(/<Body>([^<]*)<\/Body>/g)].map((match) => decodeEntities(match[1]));
  const handles = [...received.matchAll(/<ReceiptHandle>([^<]*)<\/ReceiptHandle>/g)].map((match) => decodeEntities(match[1]));
  for (const handle of handles) {
    await post(new URLSearchParams({ Action: "DeleteMessage", QueueUrl: queueUrl, ReceiptHandle: handle }));
  }
  return { count: bodies.length, bodies };
}

function decodeEntities(value: string): string {
  return value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.url.replace(/^file:\/\//, "").split("?")[0]);
if (isMain) {
  const args = process.argv.slice(2);
  const rateArg = args.find((arg) => arg.startsWith("--rate="));
  const runner = args.includes("--install-schedule")
    ? installSchedule(rateArg ? rateArg.slice("--rate=".length) : undefined)
    : args.includes("--uninstall-schedule") ? uninstallSchedule()
    : args.includes("--state") ? scheduleState()
    : tick(args.includes("--once"), Number(args.find((arg) => arg.startsWith("--interval-ms="))?.split("=")[1] ?? 15) * 1000);
  runner.catch((error: unknown) => {
    console.error(`[region-daemon] ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  });
}
