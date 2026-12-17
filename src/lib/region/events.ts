import { DynamoDBError, type RegionEndpoint } from "./ddb";

/**
 * The EventBridge client for the workbox queue plane: the daemon installs its
 * own schedule (a rule on the default bus with its workbox queue as the sole
 * target), so Region127's lazy scheduler and the daemon's exclusive SQS
 * long-polls form the whole loop without any background process in the
 * emulator. Scheduling authority stays Hubnot's - these rules drive
 * workbox's own re-index and housekeeping passes only.
 */

interface EventsEnvelope {
  error?: { code?: string; message?: string };
}

async function callEvents<T>(options: RegionEndpoint, op: string, payload: unknown): Promise<T> {
  const url = `${options.endpoint.replace(/\/+$/, "")}/eventbridge`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": `AWSEvents.${op}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const raw = await response.text();
  const body = (raw ? JSON.parse(raw) : {}) as T & EventsEnvelope;
  if (!response.ok) {
    const type = (body as unknown as { __type?: string }).__type
      ?? response.headers.get("x-amzn-ErrorType") ?? "unknown";
    const code = type.split("#").pop() || "unknown";
    const envelopeError = (body as unknown as EventsEnvelope).error;
    const message = envelopeError?.message ?? (body as unknown as { message?: string }).message ?? code;
    throw new DynamoDBError(op, code, message);
  }
  return body;
}

export interface ScheduleRuleOptions {
  /** Cron or rate expression, e.g. `rate(1 minute)` or `cron(* * * * ? *)`. */
  scheduleExpression: string;
  /** The SQS queue ARN that receives each Scheduled Event. */
  queueArn: string;
  ruleName: string;
  busName: string;
}

/** Install (or update) the daemon's schedule rule with the queue as its only target. */
export async function installScheduleRule(options: RegionEndpoint, rule: ScheduleRuleOptions): Promise<string> {
  await callEvents(options, "PutRule", {
    EventBusName: rule.busName,
    Name: rule.ruleName,
    State: "ENABLED",
    ScheduleExpression: rule.scheduleExpression,
  });
  await callEvents(options, "PutTargets", {
    EventBusName: rule.busName,
    Rule: rule.ruleName,
    Targets: [{ Id: "workbox-daemon", Arn: rule.queueArn }],
  });
  return `arn:aws:events:us-east-1:000000000000:rule/${rule.busName}/${rule.ruleName}`;
}

export async function deleteScheduleRule(options: RegionEndpoint, busName: string, ruleName: string): Promise<void> {
  await callEvents(options, "DeleteRule", { EventBusName: busName, Name: ruleName });
}

export async function describeScheduleRule(options: RegionEndpoint, busName: string, ruleName: string): Promise<unknown | null> {
  const body = await callEvents<{ Arn?: string; ScheduleExpression?: string }>(options, "DescribeRule",
    { EventBusName: busName, Name: ruleName });
  return body ?? null;
}
