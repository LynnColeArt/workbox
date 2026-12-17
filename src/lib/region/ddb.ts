/**
 * A minimal DynamoDB HTTP client for the Region127 (or real AWS) gateway.
 *
 * Region127 accepts unsigned AWS JSON on its SDK path (`/ddb`); the client
 * speaks standard DynamoDB JSON attribute values and treats every row as
 * `(pk, sk, payload)` so the projection mirrors the local SQLite read model
 * without typed-attribute ceremony. Only the operations the driver uses are
 * implemented: table lifecycle, PutItem, GetItem, Query and DeleteItem.
 */

export class DynamoDBError extends Error {
  readonly code: string;

  constructor(operation: string, code: string, message: string) {
    super(`${operation} refused (${code}): ${message}`);
    this.name = "DynamoDBError";
    this.code = code;
  }
}

export interface RegionEndpoint {
  endpoint: string;
  fetchImpl?: typeof fetch;
}

async function call<T>(options: RegionEndpoint, op: string, payload: unknown): Promise<T> {
  const url = `${options.endpoint.replace(/\/+$/, "")}/ddb`;
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/x-amz-json-1.0", "x-amz-target": `DynamoDB_20120810.${op}` },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  const raw = await response.text();
  const body: Record<string, unknown> = raw ? JSON.parse(raw) as Record<string, unknown> : {};
  if (!response.ok) {
    const type = typeof body.__type === "string" ? body.__type
      : response.headers.get("x-amzn-ErrorType") || "unknown";
    const code = type.split("#").pop() || "unknown";
    const message = typeof body.message === "string" && body.message
      ? body.message : typeof body.Message === "string" ? body.Message : code;
    throw new DynamoDBError(op, code, message);
  }
  return body as T;
}

/** Encode a flat string/number row into DynamoDB attribute values. */
export function encodeRow(row: Record<string, string | number>): Record<string, { S: string }> {
  const item: Record<string, { S: string }> = {};
  for (const [key, value] of Object.entries(row)) item[key] = { S: String(value) };
  return item;
}

export function decodeItem(item: Record<string, { S: string }> | undefined): Record<string, string> | null {
  if (!item) return null;
  const row: Record<string, string> = {};
  for (const [key, value] of Object.entries(item)) {
    if (value && typeof value === "object" && typeof value.S === "string") row[key] = value.S;
  }
  return row;
}

export function sortKeyForNumber(number: number | null, tieBreak: string): string {
  return `${number === null ? "f".repeat(12) : String(number).padStart(12, "0")}:${tieBreak}`;
}

export async function listTableNames(options: RegionEndpoint): Promise<string[]> {
  const body = await call<{ TableNames: string[] }>(options, "ListTables", {});
  return body.TableNames ?? [];
}

export interface TableKeys {
  hash: string;
  range: string;
}

export async function ensureTable(options: RegionEndpoint, name: string, keys: TableKeys): Promise<void> {
  if ((await listTableNames(options)).includes(name)) return;
  await call(options, "CreateTable", {
    TableName: name,
    KeySchema: [{ AttributeName: keys.hash, KeyType: "HASH" }, { AttributeName: keys.range, KeyType: "RANGE" }],
    AttributeDefinitions: [
      { AttributeName: keys.hash, AttributeType: "S" },
      { AttributeName: keys.range, AttributeType: "S" },
    ],
  });
}

export async function deleteTable(options: RegionEndpoint, name: string): Promise<void> {
  await call(options, "DeleteTable", { TableName: name });
}

export async function putRow(options: RegionEndpoint, table: string, row: Record<string, string | number>): Promise<void> {
  await call(options, "PutItem", { TableName: table, Item: encodeRow(row) });
}

export async function getRow(options: RegionEndpoint, table: string,
  key: Record<string, string | number>): Promise<Record<string, string> | null> {
  const body = await call<{ Item?: Record<string, { S: string }> }>(options, "GetItem",
    { TableName: table, Key: encodeRow(key) });
  return decodeItem(body.Item);
}

export async function queryRows(options: RegionEndpoint, table: string,
  { hash, hashValue, reverse = false }: { hash: string; hashValue: string; reverse?: boolean },
): Promise<Array<Record<string, string>>> {
  // Key-equality queries only: Region127's closed surface is proven for these,
  // and local-scale projections filter client-side when they need to.
  const body = await call<{ Items: Array<Record<string, { S: string }>> }>(options, "Query", {
    TableName: table,
    ConsistentRead: true,
    ScanIndexForward: !reverse,
    KeyConditionExpression: "#p = :p",
    ExpressionAttributeNames: { "#p": hash },
    ExpressionAttributeValues: { ":p": { S: hashValue } },
  });
  return (body.Items ?? []).map(decodeItem).filter((row): row is Record<string, string> => row !== null);
}

export async function deleteRow(options: RegionEndpoint, table: string,
  key: Record<string, string | number>): Promise<void> {
  await call(options, "DeleteItem", { TableName: table, Key: encodeRow(key) });
}
