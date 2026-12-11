import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { qualifyGuidedProposal } from "./guided-proposal.ts";

async function main() {
  const artifacts = "/tmp/qualification-artifacts";
  mkdirSync(artifacts, { recursive: true });
  const hn = process.env.WORKBOX_HN_BIN ?? "/usr/local/bin/hn";
  const pin = JSON.parse(readFileSync("scripts/qualification/native-pins.json", "utf8"));
  const nativeDigest = createHash("sha256").update(readFileSync(hn)).digest("hex");
  assert.equal(nativeDigest, pin.binary.sha256);
  const guided = await qualifyGuidedProposal(artifacts);
  for (const capability of pin.capabilities) {
    assert.ok(Object.hasOwn(guided.capabilities.data.capabilities, capability), "Missing Hubnot capability " + capability);
  }
  const cases = [
    "collaboration-native", "issues-parity", "collaboration-journeys", "discussions-parity",
    "proposal-detail-web", "automatic-proposal-checks-journey", "proposal-branch-selection", "markdown-editor-parity",
  ];
  const filePaths = cases.map(name => "tests/" + name + ".test.ts");
  const env: NodeJS.ProcessEnv = { ...process.env, WORKBOX_HN_BIN: hn, WORKBOX_AUTOMATIC_CHECKS_HN: hn,
    WORKBOX_COLLABORATION_JOURNEYS_TEST: "1", WORKBOX_ISSUES_PARITY_TEST: "1", WORKBOX_PROPOSAL_WEB_TEST: "1", WORKBOX_MARKDOWN_PARITY_TEST: "1" };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_CONFIG_")) delete env[key];
  const command = ["--import", "tsx", "--test", "--test-reporter=tap", "--test-concurrency=1", ...filePaths];
  const transcript = execFileSync(process.execPath, command, { env, encoding: "utf8", timeout: 240_000 });
  assert.match(transcript, /^# fail 0$/m);
  assert.match(transcript, /^# skipped 0$/m);
  const matrixEvidence = {
    R1: ["VERBATIM capabilities, acting identity and exact binary hash"],
    R2: ["issues-parity", "signed Chromium creation and MCP readback"],
    R3: ["issues-parity", "collaboration-native"],
    R4: ["issues-parity", "collaboration-native"],
    R5: ["issues-parity", "collaboration-native", "collaboration-journeys"],
    R6: ["collaboration-journeys", "discussions-parity"],
    R7: ["collaboration-native", "collaboration-journeys", "discussions-parity", "Chromium creation and signed MCP reply"],
    R8: ["proposal-detail-web", "guided exact MCP status, browser acceptance and merge"],
    R9: ["guided browser and MCP authorized rejection and non-maintainer denial"],
    R10: ["guided browser/MCP stale branch denial and exact acceptance/merge replay", "proposal-branch-selection"],
    R11: ["automatic-proposal-checks-journey"],
    R12: ["issues-parity", "collaboration-journeys", "guided non-maintainer denial"],
  };
  const sources = Object.fromEntries(filePaths.map(path => [path, createHash("sha256").update(readFileSync(path)).digest("hex")]));
  writeFileSync(join(artifacts, "collaboration-acceptance.json"), JSON.stringify({
    schema: "workbox.collaboration-acceptance/1", platform: process.platform, arch: process.arch,
    node: process.version, hubnot_commit: pin.hubnot_commit, hubnot_sha256: nativeDigest,
    matrixEvidence, guided, sources, command: [process.execPath, ...command], transcript,
  }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
