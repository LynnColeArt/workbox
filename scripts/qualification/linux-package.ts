import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const buildDir = ".next";
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function firstRun(server: string, state: string, hn?: string) {
  const root = join(state, "projects");
  const project = "fresh-qualification";
  mkdirSync(join(root, project), { recursive: true });
  mkdirSync(join(state, "config"), { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/local/bin:/usr/bin:/bin", HOME: state, XDG_CONFIG_HOME: join(state, "config"),
    WORKBOX_DB_PATH: join(state, "workbox.db"), WORKBOX_PROJECTS_ROOT: root,
    WORKBOX_HN_BIN: hn ?? join(state, "unavailable-hn"), NEXT_TELEMETRY_DISABLED: "1",
    NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: "0",
  };
  const repo = join(root, project);
  const command = (bin: string, ...args: string[]) =>
    execFileSync(bin, args, { cwd: repo, env, encoding: "utf8", timeout: 15_000 }).trim();
  command("git", "init", "-q", "-b", "main");
  if (!hn) return testMissingBackend(server, state, repo, env, project);
  command(hn, "init", "--name", "Linux install fixture");
  const capabilities = JSON.parse(command(hn, "capabilities", "--json"));
  assert.ok(capabilities.data.capabilities["native.discovery"]);
  const version = JSON.parse(command(hn, "version", "--json"));
  return launchAndCheck(server, state, env, project, { capabilities, version });
}

async function testMissingBackend(server: string, state: string, repo: string,
  env: NodeJS.ProcessEnv, project: string) {
  // Seed an owned Hubnot project through the bundled native binary, then launch
  // with the configured binary absent to verify graceful capability handling.
  const bundled = join(server, "bin", "hn");
  execFileSync(bundled, ["init", "--name", "Unavailable backend fixture"], {cwd: repo, env, timeout: 15_000});
  return launchAndCheck(server, state, env, project, null);
}

async function launchAndCheck(server: string, state: string, env: NodeJS.ProcessEnv,
  project: string, backend: unknown) {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  assert.ok(address && typeof address !== "string");
  await new Promise<void>((ok, fail) => reservation.close(error => error ? fail(error) : ok()));
  const child = spawn(process.execPath, ["server.js"], {
    cwd: server, env: {...env, PORT: String(address.port)}, stdio: ["ignore", "pipe", "pipe"],
  });
  let verified = false;
  const stopped = once(child, "close");
  let logs = "";
  child.stdout.on("data", data => { logs += data; });
  child.stderr.on("data", data => { logs += data; });
  try {
    let origin: string | undefined;
    for (let retry = 0; retry < 200; retry++) {
      const url = logs.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (child.exitCode !== null) throw new Error("Packaged server exited:\n" + logs);
      if (url) {
        const response = await fetch(url, {signal: AbortSignal.timeout(2000)}).catch(() => null);
        if (response?.ok) {
          assert.match(await response.text(), /Dashboard/);
          origin = url;
          break;
        }
      }
      await delay(50);
    }
    assert.ok(origin, "Packaged server did not start:\n" + logs);
    const sync = await fetch(origin + "/api/sync", { method: "POST", signal: AbortSignal.timeout(15_000) });
    assert.equal(sync.status, 200);
    const discovery = await sync.json();
    assert.ok(discovery.ok && discovery.data.some((item: { project: string }) => item.project === project), JSON.stringify(discovery));
    assert.ok(existsSync(join(state, "workbox.db")));
    const response = await fetch(origin + "/p/" + project + "/settings/migrations", {signal: AbortSignal.timeout(30_000)});
    assert.equal(response.status, 200);
    const html = await response.text();
    if (backend) {
      assert.match(html, /Preview migration/);
      assert.doesNotMatch(html, /Migration catalog unavailable/);
    } else {
      assert.match(html, /Migration catalog unavailable/);
      assert.doesNotMatch(html, /Preview migration/);
    }
    verified = true;
    return { discovery, backend, migratedCatalogAvailable: !!backend };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    const [exit, signal] = await stopped;
    if (verified) assert.ok(exit === 0 || signal === "SIGTERM" || exit === 143, "Packaged server did not stop cleanly:\n" + logs);
  }
}

async function main() {
  assert.equal(process.platform, "linux");
  const context = mkdtempSync(join(tmpdir(), "workbox-package-"));
  const factoryContext = "/work/context.json";
  try {
    const go = process.env.WORKBOX_PACKAGE_GO ?? (existsSync("/usr/local/go/bin/go") ? "/usr/local/go/bin/go" : "go");
    const hn = process.env.WORKBOX_HN_BIN ?? "/usr/local/bin/hn";
    const lock = JSON.parse(readFileSync("scripts/qualification/native-pins.json", "utf8"));
    assert.equal(sha256(hn), lock.binary.sha256);
    const base = existsSync(factoryContext) ? JSON.parse(readFileSync(factoryContext, "utf8")).base
      : execFileSync("git", ["rev-parse", "HEAD"], {encoding: "utf8"}).trim();
    assert.match(base, /^[0-9a-f]{40,64}$/);
    const next = resolve("node_modules/next/dist/bin/next");
    execFileSync(process.execPath, [next, "build"], {
      env: { ...process.env, WORKBOX_LINUX_PACKAGE: "1", WORKBOX_PACKAGE_SOURCE: base, NEXT_TELEMETRY_DISABLED: "1" },
      timeout: 480_000, stdio: "inherit",
    });
    const staging = join(context, "staging");
    mkdirSync(staging);
    for (const path of [buildDir, "node_modules", "package.json", "server.js"]) {
      cpSync(join(buildDir, "standalone", path), join(staging, path), {recursive: true, verbatimSymlinks: true});
    }
    cpSync(join(buildDir, "static"), join(staging, buildDir, "static"), {recursive: true});
    if (existsSync("public")) cpSync("public", join(staging, "public"), {recursive: true});
    mkdirSync(join(staging, "bin"), {recursive: true});
    const native = join(staging, "bin", "hn");
    copyFileSync(hn, native);
    chmodSync(native, 0o755);
    const goArchive = join(context, "archive");
    execFileSync(go, ["build", "-buildvcs=false", "-trimpath", "-o", goArchive, "scripts/qualification/linux-package-archive.go"], {timeout: 120_000});
    const copy = join(context, "second-staging");
    cpSync(staging, copy, {recursive: true, verbatimSymlinks: true});
    const bundle = join(context, "workbox-linux.tar.gz");
    const repeat = join(context, "workbox-linux-repeat.tar.gz");
    execFileSync(goArchive, [staging, bundle], {timeout: 120_000});
    execFileSync(goArchive, [copy, repeat], {timeout: 120_000});
    const digest = sha256(bundle);
    assert.equal(sha256(repeat), digest, "Repackaging the built payload changed the release artifact");
    const install = (name: string) => {
      const directory = join(context, name);
      mkdirSync(directory);
      execFileSync("tar", ["-xzf", bundle, "-C", directory], {timeout: 120_000});
      assert.equal(sha256(join(directory, "bin", "hn")), lock.binary.sha256);
      return directory;
    };
    const first = install("install-one");
    const initial = await firstRun(first, join(context, "state-one"), join(first, "bin", "hn"));
    rmSync(first, {recursive: true, force: true});
    const second = install("install-two");
    const repeated = await firstRun(second, join(context, "state-two"), join(second, "bin", "hn"));
    const unavailable = await firstRun(second, join(context, "state-no-backend"), undefined);
    const filename = "workbox-linux-" + process.arch + ".tar.gz";
    if (process.env.WORKBOX_PACKAGE_OUT) {
      const exported = join(process.env.WORKBOX_PACKAGE_OUT, filename);
      copyFileSync(bundle, exported, constants.COPYFILE_EXCL);
      assert.equal(sha256(exported), digest);
    }
    const output = "/tmp/qualification-artifacts";
    mkdirSync(output, {recursive: true});
    writeFileSync(join(output, "linux-package-acceptance.json"), JSON.stringify({
      schema: "workbox.linux-package-acceptance/1", base, platform: process.platform, arch: process.arch,
      node: process.version, git: execFileSync("git", ["--version"], {encoding: "utf8"}).trim(),
      go: execFileSync(go, ["version"], {encoding: "utf8"}).trim(),
      artifact: { filename, sha256: digest, independentStagingCopies: 2 },
      hubnot: { commit: lock.hubnot_commit, sha256: lock.binary.sha256 },
      initial, repeated, unavailable,
      limitations: ["Repeated archive generation from the exact compiled payload", "Linux HTTP installation and service startup only"],
    }, null, 2));
  } finally {
    rmSync(context, {recursive: true, force: true});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
