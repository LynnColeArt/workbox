import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import fs from "node:fs";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { verifyOfflinePullRequest } from "./migration-review-helper.ts";
async function main() {
const root = mkdtempSync(join(tmpdir(), "workbox-hn-source-"));
const source = join(root, "source");
const dest = join(root, "destination");
const project = "offline-migration-fixture";
const migrationsPath = join(root, "migrations");
const sessionRoot = join(migrationsPath, createHash("sha256").update(JSON.stringify([project, dest])).digest("hex"));
mkdirSync(sessionRoot, { recursive: true });
const sessionId = randomUUID();
const session = join(sessionRoot, sessionId);
const hn = process.env.WORKBOX_HN_BIN ?? "/usr/local/bin/hn";
process.env.WORKBOX_HN_BIN = hn;
const env: NodeJS.ProcessEnv = { ...process.env, HN_GITHUB_TOKEN: "fixture", GIT_CONFIG_GLOBAL:"/dev/null", GIT_CONFIG_NOSYSTEM:"1" };
for (const key of Object.keys(env)) if (key === "GIT_CONFIG_COUNT" || key === "GIT_CONFIG_PARAMETERS" || key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) delete env[key];
const git = (cwd: string, ...argv: string[]) => execFileSync("git", argv, {cwd, env, encoding:"utf8", stdio:["ignore","pipe","pipe"]}).trim();
const run = (cwd: string, ...argv: string[]) => new Promise<string>((resolve,reject) => {
  const child = spawn(hn, argv, {cwd,env,stdio:["ignore","pipe","pipe"]});
  let output="", errors="";
  child.stdout.on("data", b=>output+=b);
  child.stderr.on("data", b=>errors+=b);
  child.on("error", reject);
  child.on("exit", status=>status===0 ? resolve(output) : reject(new Error(argv.join(" ") + "\n" + errors + "\n" + output)));
});
git(root,"init","-q","-b","main",source);
git(source,"config","user.name","Fixture");
git(source,"config","user.email","fixture@example.invalid");
writeFileSync(join(source,"audit.txt"),"base\n"); git(source,"add","audit.txt"); git(source,"commit","-qm","Base");
const base = git(source,"rev-parse","HEAD");
git(source,"switch","-qc","reviewed"); writeFileSync(join(source,"audit.txt"),"reviewed\n"); git(source,"commit","-qam","Reviewed change");
const head = git(source,"rev-parse","HEAD");
git(root,"init","-q","-b","main",dest);
git(dest,"config","core.fsync","all");
const time="2026-01-02T00:00:00Z", user={login:"fixture-author"};
const item=(id: number, values: Record<string, unknown>)=>({id,node_id:"node"+id,user,created_at:time,updated_at:time,...values});
const routes: Record<string, unknown> = {
  "/repos/a/b": {id:42,node_id:"R42",full_name:"a/b",created_at:time,has_issues:true},
  "/repos/a/b/issues": [item(51,{number:4,title:"Offline fixture issue",body:"Issue conversation",state:"open",labels:[],assignees:[],html_url:"https://example.invalid/a/b/issues/4"})],
  "/repos/a/b/issues/4/comments":[item(52,{body:"Imported issue reply",html_url:"https://example.invalid/a/b/issues/4#issuecomment-52"})],
  "/repos/a/b/issues/1/comments":[item(31,{body:"Imported pull request conversation"})],
  "/repos/a/b/pulls":[item(11,{number:1,title:"Offline fixture pull",body:"Preserved source",state:"closed",html_url:"https://example.invalid/a/b/pull/1",base:{sha:base},head:{sha:head},merged_at:time,merge_commit_sha:head})],
  "/repos/a/b/pulls/1/reviews":[item(21,{body:"Preserved approval",state:"APPROVED",submitted_at:time})],
  "/repos/a/b/pulls/1/comments":[item(22,{body:"Preserved inline review",path:"audit.txt",line:1,original_line:1,side:"RIGHT",original_commit_id:head,pull_request_review_id:21,diff_hunk:"@@ -1 +1 @@\n-base\n+reviewed"})]
};
const server=createServer((req,res)=>{res.setHeader("content-type","application/json");res.end(JSON.stringify(routes[(req.url || "").split("?")[0]]??[]));});
await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
const catalog = JSON.parse(await run(dest, "migrate", "catalog"));
assert.equal(catalog.schema,"hn.migration-catalog/2");
assert.ok(catalog.paths.some((path: { source: string; destination: string }) => path.source === "github" && path.destination === "local"));
let planned: string;
try {
  const endpoint="http://127.0.0.1:"+(server.address() as AddressInfo).port;
  const plan=await run(dest,"migrate","plan","--session",session,"--source-kind","github","--source-endpoint",endpoint,"--source-api-version","2022-11-28","--source-credential-mode","bearer","--source-repository","a/b","--source-git",source,"--kind","issue","--kind","comment","--kind","change_request","--kind","review","--kind","inline_comment","--destination-kind","local","--destination-repository",dest,"--decision","local/governance=preserve");
  planned = plan;
} finally { await new Promise<void>(resolve=>server.close(() => resolve())); }

const tools=join(root,"instrumentation");
const marker=join(root,"durable-ref");
mkdirSync(tools);
writeFileSync(join(tools,"git"), `#!/bin/sh
case "$*" in
 *update-ref*--stdin*)
   case "$*" in
     *"$WB_DEST/"*|*"$WB_DEST "*)
       /usr/bin/git "$@" || exit $?
       refs=$(/usr/bin/git -C "$WB_DEST" for-each-ref --format='%(refname) %(objectname)' refs/hn/migrations)
       if [ -n "$refs" ]; then
         printf '%s\\n' "$refs" > "$WB_DURABLE"
         exec /bin/sleep 30
       fi
       exit 0
       ;;
   esac
   ;;
esac
exec /usr/bin/git "$@"
`,{mode:0o700});
const pending = JSON.parse(await run(dest, "migrate", "inspect", "--session", session));
assert.equal(pending.schema, "hn.migration-inspect/1");
const preserved = JSON.stringify(pending.snapshot.records);
for (const fact of ['Offline fixture issue', 'Imported issue reply', '"kind":"change_request"', '"kind":"inline_comment"']) {
  assert.ok(preserved.includes(fact), "Saved plan omitted: " + fact);
}
const unchanged = git(dest,"for-each-ref","--format=%(refname) %(objectname)");
await assert.rejects(() => run(dest, "migrate", "apply", "--session", session), /confirm/i);
assert.equal(git(dest,"for-each-ref","--format=%(refname) %(objectname)"), unchanged);
const argv=["migrate","apply","--session",session,"--confirm-apply"];
const child=spawn(hn,argv,{cwd:dest,env:{...env,PATH:tools+":"+env.PATH,WB_DEST:dest,WB_DURABLE:marker},detached:true,stdio:"ignore"});
const exited=once(child,"exit");
assert.ok(child.pid, "native child did not start");
const pid=child.pid;
try {
  for (let i=0;i<400 && !existsSync(marker) && child.exitCode===null;i++) await delay(25);
  assert.ok(existsSync(marker), "owned migration never made the durable ref visible");
  assert.equal(child.exitCode,null, "native process exited before observed interruption");
  const before=git(dest,"for-each-ref","--format=%(refname) %(objectname)","refs/hn/migrations","refs/hn/remotes");
  assert.match(before,/refs\/hn\/migrations\/[0-9a-f]{64} [0-9a-f]{40}/);
  assert.ok(before.includes(readFileSync(marker,"utf8").trim()));
  await assert.rejects(()=>run(dest,"migrate","resume","--session",session,"--confirm-apply"),/migration_busy|in use|active owner/i);
  process.kill(-pid,"SIGKILL");
  const [code,signal]=await exited;
  assert.equal(code,null); assert.equal(signal,"SIGKILL");
  const [migrationRef, promotion] = before.split("\n").find(line => line.startsWith("refs/hn/migrations/"))!.split(" ");
  git(dest, "update-ref", migrationRef, head, promotion);
  const divergent = git(dest, "for-each-ref", "--format=%(refname) %(objectname)", "refs/hn/migrations", "refs/hn/remotes");
  let divergence = "";
  await assert.rejects(() => run(dest, "migrate", "resume", "--session", session, "--confirm-apply"), (error: Error) => {
    divergence = error.message;
    return /mismatch|divergen|changed|baseline|owned|not confirm/i.test(error.message);
  });
  assert.equal(git(dest, "for-each-ref", "--format=%(refname) %(objectname)", "refs/hn/migrations", "refs/hn/remotes"), divergent);
  // Restore only our fixture's deliberately moved ref so the same interrupted attempt can finish.
  git(dest, "update-ref", migrationRef, promotion, head);
  await run(dest,"migrate","resume","--session",session,"--confirm-apply");
  assert.equal(git(dest,"for-each-ref","--format=%(refname) %(objectname)","refs/hn/migrations","refs/hn/remotes"),before);
  await run(dest,"migrate","resume","--session",session,"--confirm-apply");
  assert.equal(git(dest,"for-each-ref","--format=%(refname) %(objectname)","refs/hn/migrations","refs/hn/remotes"),before);
  const inspected = JSON.parse(await run(dest, "migrate", "inspect", "--session", session));
  assert.deepEqual(inspected.plan, pending.plan);
  assert.deepEqual(inspected.snapshot, pending.snapshot);
  assert.equal(inspected.progress.total, inspected.progress.confirmed);
  const prs=JSON.parse(await run(dest,"migrate","pull-requests","--repository",dest));
  assert.equal(prs.pull_requests.length,1);
  assert.match(JSON.stringify(prs),/Preserved inline review/);
  assert.match(git(dest,"diff",base,head,"--","audit.txt"),/\+reviewed/);
  const artifacts = "/tmp/qualification-artifacts";
  mkdirSync(artifacts, { recursive: true });
  const verified = await verifyOfflinePullRequest(dest, root, base, head, artifacts, project, migrationsPath, sessionId);
  const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const receipt = { schema: "workbox.migration-acceptance/1", base, head, hubnot_sha256: sha(hn),
    interrupted: true, idempotent: true, active_owner_denial: true, exact_confirmation: true,
    refs: before, witnessed: verified, catalog, planned, divergent_destination_denial: divergence, native_before: pending, native_after: inspected,
    imported_pull_requests: prs, node_version: process.version, workbox_base: JSON.parse(fs.readFileSync("/work/context.json","utf8")).base, workbox_commit: (()=>{try{return git(process.cwd(),"rev-parse","HEAD")}catch{return JSON.parse(fs.readFileSync("/work/context.json","utf8")).base}})(),
    screenshots: verified.screenshots.map(file => ({file, sha256: sha(join(artifacts,file))})) };
  writeFileSync(join(artifacts,"migration-acceptance.json"), JSON.stringify(receipt, null, 2));
} finally {
  if (child.exitCode===null && child.signalCode===null) {
    try { process.kill(-pid,"SIGKILL"); } catch {}
    await exited;
  }
}

}
main().catch(error => { console.error(error); process.exitCode = 1; });
