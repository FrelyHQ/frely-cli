import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFile as execFileCallback } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { VERSION } from "../version.js";
import { inspectInstallation, manualUpdateCommand } from "./installation.js";
import { compareVersions, latestRelease, standaloneAsset } from "./release.js";
import { acquireMaintenance, MaintenanceBusyError, MaintenanceGate, serveMaintenance } from "./maintenance.js";
import { gzipSync } from "node:zlib";
import { gunzipLimited, prepareStandalone, syncInstalledOcu, update, validateStandalone, type UpdateDependencies } from "./update.js";

const execFile = promisify(execFileCallback);
const NEW = "999.0.0";

test("detect npm custom prefix, refuse local links and source/temporary installations", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frely-detect-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const global = join(root, "custom prefix", "lib", "node_modules");
  const pkg = join(global, "frely-cli"), entry = join(pkg, "dist", "index.js");
  await mkdir(dirname(entry), { recursive: true });
  await writeFile(entry, ""); await writeFile(join(pkg, "package.json"), '{"name":"frely-cli"}');
  const options = { entry, standalone: false, find: async (name: string) => name === "npm" ? "/fake/npm" : undefined,
    run: async (_: string, args: string[]) => args[0] === "root" ? global : join(root, "custom prefix") };
  const result = await inspectInstallation(options);
  assert.equal(result.method, "npm"); assert.equal(result.prefix, join(root, "custom prefix"));
  await writeFile(join(pkg, ".git"), "gitdir: synthetic");
  assert.equal((await inspectInstallation(options)).method, "source");
  await rm(join(pkg, ".git"));
  assert.equal((await inspectInstallation({ ...options, run: async () => "/elsewhere" })).method, "unknown");
  if (process.platform !== "win32") {
    const other = join(root, "linked-global"); await mkdir(other);
    await symlink(pkg, join(other, "frely-cli"));
    assert.equal((await inspectInstallation({ ...options, run: async () => other })).method, "unknown");
  }
});

test("Bun ownership uses the global bin and registry dependency; source dependencies stay manual", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frely-bun-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "global", "node_modules", "frely-cli", "dist", "index.js");
  const bin = join(root, "bin");
  await mkdir(dirname(entry), { recursive: true }); await mkdir(bin);
  await writeFile(entry, ""); await writeFile(join(dirname(dirname(entry)), "package.json"), '{"name":"frely-cli"}');
  await writeFile(join(root, "global", "package.json"), '{"dependencies":{"frely-cli":"^0.6.2"}}');
  await symlink(entry, join(bin, "frely"));
  const options = { entry, standalone: false, find: async (name: string) => name === "bun" ? "/fake/bun" : undefined, run: async () => bin };
  assert.equal((await inspectInstallation(options)).method, "bun");
  await writeFile(join(root, "global", "package.json"), '{"dependencies":{"frely-cli":"file:/source"}}');
  assert.equal((await inspectInstallation(options)).method, "unknown");
});

test("release lookup pins stable official versions and never follows a metadata redirect", async () => {
  const install = { method: "standalone" as const, entry: "/frely", platform: "linux" as const };
  const request: typeof fetch = async (url, init) => {
    assert.equal(String(url), "https://api.github.com/repos/FrelyHQ/frely-cli/releases/latest");
    assert.equal(init?.redirect, "error"); assert.ok(init?.signal);
    return Response.json({ draft: false, prerelease: false, tag_name: "v1.2.3" });
  };
  assert.deepEqual((await latestRelease(install, request)).sources?.[0], { kind: "github", baseUrl: "https://github.com/FrelyHQ/frely-cli/releases/download/v1.2.3" });
  for (const tag of ["v1.2.3-rc.1", "v1.2.3/evil", "v01.2.3", "../bad"]) {
    await assert.rejects(latestRelease(install, async () => Response.json({ draft: false, prerelease: false, tag_name: tag })));
  }
  const npm = { method: "npm" as const, entry: "/frely", platform: "linux" as const, manager: "npm", prefix: "/p" };
  const packument = (latest: string, versions: string[]) => async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), "https://registry.npmjs.org/frely-cli");
    assert.equal(new Headers(init?.headers).get("accept"), "application/vnd.npm.install-v1+json");
    return Response.json({ name: "frely-cli", "dist-tags": { latest }, versions: Object.fromEntries(versions.map((v) => [v, {}])) });
  };
  assert.equal((await latestRelease(npm, packument("1.2.3", ["1.2.2", "1.2.3"]))).version, "1.2.3");
  // A publish still processing on npm is not offered: the installer could not resolve it yet.
  await assert.rejects(latestRelease(npm, packument("1.2.3", ["1.2.2"])));
  assert.equal(compareVersions("1.10.0", "1.9.0"), 1);
  assert.equal(compareVersions("1.2.3", "1.2.3-rc.1"), 1);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
});

test("standalone preparation leaves original intact; replacement and recovery use prepared copies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frely-replace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "frely"); await writeFile(entry, "old");
  const hash = createHash("sha256").update("new").digest("hex");
  const prepared = await prepareStandalone({ method: "standalone", entry, platform: "linux" }, { version: "1.2.3", sources: [{ kind: "github", baseUrl: "https://example.invalid" }] },
    async (url, path) => { if (url.endsWith(".sig")) throw new Error("404"); await writeFile(path, url.endsWith(".sha256") ? `${hash}  frely\n` : url.endsWith(".gz") ? gzipSync("new") : "new"); }, async () => "1.2.3");
  assert.equal(await readFile(entry, "utf8"), "old");
  await prepared.apply(); assert.equal(await readFile(entry, "utf8"), "new");
  await prepared.restore(); assert.equal(await readFile(entry, "utf8"), "old");
  await prepared.cleanup();
  let executed = false;
  await assert.rejects(validateStandalone(entry, "0".repeat(64), "1.2.3", async () => { executed = true; return "1.2.3"; }), /checksum mismatch/);
  assert.equal(executed, false); assert.equal(await readFile(entry, "utf8"), "old");
});

test("private maintenance pauses new work, waits for inflight completion and resumes on disconnect", { skip: process.platform === "win32" }, async (t) => {
  // macOS AF_UNIX paths must stay short, even when the OS temp directory is long.
  const root = await mkdtemp("/tmp/frely-gate-");
  const gate = new MaintenanceGate(), path = join(root, "update.sock");
  const close = await serveMaintenance(gate, path);
  t.after(async () => { await close(); await rm(root, { recursive: true, force: true }); });
  const finish = gate.enter();
  const pending = acquireMaintenance(process.pid, path);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.throws(() => gate.enter(), /preparing an update/);
  finish();
  const release = await pending;
  assert.equal(gate.idle, true); release();
  await new Promise((resolve) => setTimeout(resolve, 50));
  gate.enter()();
  const unregister = gate.registerProcesses(() => 1);
  await assert.rejects(acquireMaintenance(process.pid, path), /busy/);
  unregister();
  await new Promise((resolve) => setTimeout(resolve, 50));
  gate.enter()();
});

function fixture(active = true) {
  const calls: string[] = [];
  let version = VERSION, running = active;
  const installation = { method: "standalone" as const, entry: "/synthetic/frely", platform: "linux" as const };
  const d: UpdateDependencies = {
    interactive: () => false, runWindowsUpdate: () => { calls.push("win-update"); },
    assertLoginUsable: async () => {},
    serviceWatchesInstallation: async () => true,
    inspectInstallation: async () => installation,
    latestRelease: async () => ({ version: NEW }),
    installedVersion: async () => version,
    serviceStatus: async () => ({ installed: true, active: running, platform: "linux", pid: running ? 123 : undefined } as Awaited<ReturnType<UpdateDependencies["serviceStatus"]>>),
    serviceCommand: async () => [installation.entry, "mcp", "serve"],
    stopMcpService: async () => { calls.push("stop"); running = false; return d.serviceStatus(); },
    startMcpService: async () => { calls.push("start"); running = true; return d.serviceStatus(); },
    readDeviceBinding: async () => null, readConnectionStatus: async () => null,
    acquireMaintenance: async () => { calls.push("drain"); return () => { calls.push("resume"); }; },
    prepareAppUpdate: async () => undefined,
    prepareStandalone: async () => ({ apply: async () => { calls.push("apply"); version = NEW; }, restore: async () => { calls.push("restore"); version = VERSION; }, cleanup: async () => { calls.push("cleanup"); } }),
    installPackage: async () => { throw new Error("not used"); },
    lockInstallation: async () => { calls.push("lock"); return async () => { calls.push("unlock"); }; },
    pause: async () => {},
    syncInstalledOcu: async () => "skipped",
  };
  return { d, calls, installation };
}

test("self update invokes the verified new executable, even without an installed service", { skip: process.platform === "win32" }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frely-update-companion-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "frely");
  const { d, calls } = fixture(false);
  const write: string[] = [];
  const installation = { method: "standalone" as const, entry, platform: process.platform };
  d.inspectInstallation = async () => installation;
  d.installedVersion = async () => (await readFile(entry, "utf8")).includes(NEW) ? NEW : VERSION;
  d.prepareStandalone = async () => ({
    apply: async () => {
      await writeFile(entry, `#!/bin/sh\n# ${NEW}\n[ "$1" = self ] && [ "$2" = sync-computer-runtime ] || exit 3\nprintf 'kept_previous\\n'\n`);
      await chmod(entry, 0o700);
      calls.push("apply");
    },
    restore: async () => { calls.push("restore"); },
    cleanup: async () => {},
  });
  d.syncInstalledOcu = syncInstalledOcu;
  assert.equal((await update((line) => write.push(line), d)).state, "updated");
  assert.match(write.join(""), /previous version remains available/u);
  assert.deepEqual(calls.filter((name) => name === "apply" || name === "restore" || name === "start"), ["apply"]);
});

test("update restores active service, preserves stopped service and does not mistake offline for install failure", async () => {
  for (const active of [false, true]) {
    const { d, calls } = fixture(active);
    const result = await update(() => {}, d);
    assert.equal(result.state, "updated");
    assert.equal(calls.includes("start"), active); assert.equal(calls.includes("stop"), active);
    assert.equal(calls.includes("restore"), false);
    assert.equal(calls.at(-1), "unlock");
  }
});

test("an application-only update replaces nothing else, and skips the full download", async () => {
  const { d, calls } = fixture(true);
  d.prepareAppUpdate = async () => ({ apply: async () => { calls.push("apply-app"); }, restore: async () => { calls.push("restore-app"); }, cleanup: async () => { calls.push("cleanup-app"); } });
  d.prepareStandalone = async () => { throw new Error("the full download must not start"); };
  d.installedVersion = async () => (calls.includes("apply-app") ? NEW : VERSION);
  assert.equal((await update(() => {}, d)).state, "updated");
  assert.deepEqual(calls.filter((call) => call.endsWith("-app")), ["apply-app", "cleanup-app"]);
});

test("on Windows an application-only update needs no installer; without one the installer command is still offered", async () => {
  const win = { method: "standalone" as const, entry: "C:\\f\\frely.exe", platform: "win32" as const };
  const withApp = fixture(false);
  withApp.d.inspectInstallation = async () => win;
  withApp.d.prepareAppUpdate = async () => ({ apply: async () => { withApp.calls.push("apply-app"); }, restore: async () => {}, cleanup: async () => {} });
  withApp.d.installedVersion = async () => (withApp.calls.includes("apply-app") ? NEW : VERSION);
  assert.equal((await update(() => {}, withApp.d)).state, "updated");
  const without = fixture(false);
  without.d.inspectInstallation = async () => win;
  assert.equal((await update(() => {}, without.d)).state, "manual");
});

test("busy or mismatched service cancels before replacement or stop", async () => {
  for (const mismatch of [false, true]) {
    const { d, calls } = fixture();
    if (mismatch) d.serviceCommand = async () => ["/another/frely"];
    else d.acquireMaintenance = async () => { throw new Error("busy"); };
    await assert.rejects(update(() => {}, d), mismatch ? /does not match/ : /busy/);
    assert.equal(calls.includes("stop"), false); assert.equal(calls.includes("apply"), false);
  }
});

test("a busy service whose watcher is on gets the new version installed without a stop; otherwise the update is refused", async () => {
  const busy = new MaintenanceBusyError();
  const queued = fixture();
  queued.d.acquireMaintenance = async () => { throw busy; };
  const result = await update(() => {}, queued.d);
  assert.equal(result.state, "updated"); assert.match(result.message, /switches to the new version once its tasks finish/);
  assert.equal(queued.calls.includes("apply"), true);
  assert.equal(queued.calls.includes("stop"), false); assert.equal(queued.calls.includes("start"), false);
  assert.equal(queued.calls.at(-1), "unlock");
  const unwatched = fixture();
  unwatched.d.acquireMaintenance = async () => { throw busy; };
  unwatched.d.serviceWatchesInstallation = async () => false;
  await assert.rejects(update(() => {}, unwatched.d), /busy/);
  assert.equal(unwatched.calls.includes("apply"), false); assert.equal(unwatched.calls.includes("stop"), false);
  const failed = fixture();
  failed.d.acquireMaintenance = async () => { throw busy; };
  failed.d.prepareStandalone = async () => ({ apply: async () => { failed.calls.push("apply"); }, restore: async () => { failed.calls.push("restore"); }, cleanup: async () => {} });
  await assert.rejects(update(() => {}, failed.d), /did not report the target version/);
  assert.ok(failed.calls.includes("restore")); assert.equal(failed.calls.includes("stop"), false);
});

test("failed installation attempts recovery and restarts the original service", async () => {
  const { d, calls } = fixture();
  d.prepareStandalone = async () => ({ apply: async () => { throw new Error("install failed"); }, restore: async () => { calls.push("restore"); }, cleanup: async () => {} });
  await assert.rejects(update(() => {}, d), /Restored Frely/);
  assert.ok(calls.indexOf("restore") > calls.indexOf("stop"));
  assert.ok(calls.indexOf("start") > calls.indexOf("restore"));
  assert.equal(calls.at(-1), "unlock");
});

test("Windows update and current-version no-op never acquire a lock, install or stop a service", async () => {
  const f = fixture();
  f.d.inspectInstallation = async () => ({ ...f.installation, platform: "win32" });
  const result = await update(() => {}, f.d);
  assert.equal(result.state, "manual"); assert.match(result.message, /powershell -NoProfile/);
  assert.match(result.message, /install\.ps1/); assert.deepEqual(f.calls, []);
  const old = fixture(); old.d.latestRelease = async () => ({ version: VERSION });
  assert.equal((await update(() => {}, old.d)).state, "current"); assert.deepEqual(old.calls, []);
});

test("Windows interactive update starts the installer itself instead of printing a command", async () => {
  const f = fixture(); const started: string[] = [];
  f.d.inspectInstallation = async () => ({ ...f.installation, platform: "win32" });
  f.d.interactive = () => true; f.d.runWindowsUpdate = (command: string) => { started.push(command); };
  const result = await update(() => {}, f.d);
  assert.equal(result.state, "started"); assert.equal(started.length, 1);
  assert.match(started[0]!, /^powershell -NoProfile -Command /); assert.match(started[0]!, /install\.ps1/);
  assert.deepEqual(f.calls, []);
});

test("Windows package instructions preserve manager and prefix, escape paths, and restore only a running service", () => {
  const installation = { method: "npm" as const, entry: "C:\\odd'name\\node_modules\\frely-cli\\dist\\index.js", manager: "C:\\odd'name\\npm.cmd", prefix: "C:\\odd'name", platform: "win32" as const };
  const command = manualUpdateCommand(installation, "1.2.3", false);
  assert.match(command, /frely-cli@1\.2\.3/); assert.match(command, /--prefix/); assert.match(command, /--ignore-scripts/);
  assert.match(command, /--min-release-age-exclude=frely-cli/);
  assert.doesNotMatch(command, /mcp start/);
  // The restore step must only start the installed service; `link on` could open an approval prompt mid-update.
  assert.match(manualUpdateCommand(installation, "1.2.3", true), /finally \{[^}]*mcp service start \}/);
});

test("update accepts no switches and directs version checks to doctor", async () => {
  const entry = fileURLToPath(new URL("../index.js", import.meta.url));
  for (const flag of ["--check", "--version", "--json"]) {
    await assert.rejects(execFile(process.execPath, [entry, "self", "update", flag]), (error: unknown) => {
      const result = error as { stderr: string; code: number };
      return result.code === 1 && /frely doctor/.test(result.stderr);
    });
  }
});


test("service identity changes during preparation cancel before stop or install", async () => {
  const { d, calls } = fixture();
  let observations = 0;
  d.serviceStatus = async () => ({ installed: true, active: true, platform: "linux", pid: ++observations === 1 ? 123 : 456 });
  await assert.rejects(update(() => {}, d), /service changed/);
  assert.equal(calls.includes("stop"), false); assert.equal(calls.includes("apply"), false);
  assert.equal(calls.at(-1), "unlock");
});

test("registry lookup follows an https redirect and takes the first registry that answers", async () => {
  const install = { method: "standalone" as const, entry: "/frely", platform: "linux" as const };
  const release = await latestRelease(install, async (url) => {
    const u = String(url);
    if (u.startsWith("https://api.github.com/")) throw new TypeError("fetch failed");
    if (u.startsWith("https://registry.npmjs.org/")) return new Promise<Response>(() => {});
    if (u.startsWith("https://registry.npmmirror.com/")) return new Response(null, { status: 302, headers: { location: "https://cdn.npmmirror.com/meta/latest" } });
    return Response.json({ version: "1.2.5" });
  });
  assert.equal(release.version, "1.2.5");
  await assert.rejects(latestRelease(install, async (url) => String(url).startsWith("https://api.github.com/") ? Promise.reject(new TypeError("x"))
    : new Response(null, { status: 302, headers: { location: "http://evil.test/" } })), /https/u);
});

test("registry lookup takes the higher version when a mirror lags a release", async () => {
  const install = { method: "standalone" as const, entry: "/frely", platform: "linux" as const };
  const release = await latestRelease(install, async (url) => {
    const u = String(url);
    if (u.startsWith("https://api.github.com/")) return new Response("", { status: 403 });
    return Response.json({ version: u.startsWith("https://registry.npmmirror.com/") ? "1.2.3" : "1.2.4" });
  });
  assert.equal(release.version, "1.2.4");
  assert.match((release.sources![1] as { tarballUrl: string }).tarballUrl, /1\.2\.4\.tgz$/u);
});

test("standalone lookup falls back to npmmirror when GitHub is unreachable, and download falls back source by source", async (t) => {
  const install = { method: "standalone" as const, entry: "/frely", platform: "linux" as const };
  const asked: string[] = [];
  const viaNpm = await latestRelease(install, async (url) => {
    asked.push(String(url));
    if (String(url).startsWith("https://api.github.com/")) throw new TypeError("fetch failed");
    return Response.json({ name: "@frelyhq/cli-x", version: "1.2.4" });
  });
  assert.equal(viaNpm.version, "1.2.4");
  assert.match(asked[1]!, /^https:\/\/registry\.npmmirror\.com\/@frelyhq\/cli-[a-z0-9-]+\/latest$/u);
  assert.deepEqual(viaNpm.sources?.map((source) => source.kind), ["github", "npm", "npm"]);
  assert.match((viaNpm.sources![1] as { tarballUrl: string }).tarballUrl, /^https:\/\/registry\.npmmirror\.com\/@frelyhq\/cli-[a-z0-9-]+\/-\/cli-[a-z0-9-]+-1\.2\.4\.tgz$/u);
  await assert.rejects(latestRelease(install, async () => { throw new TypeError("offline"); }), /GitHub, npmmirror and npmjs/u);
  // When every source fails, the error says why each one did.
  await assert.rejects(latestRelease(install, async (url) => {
    if (String(url).startsWith("https://api.github.com/")) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
    if (String(url).startsWith("https://registry.npmmirror.com/")) return new Response("", { status: 503 });
    throw new DOMException("timed out", "TimeoutError");
  }), /GitHub: fetch failed \(ECONNRESET\); registry\.npmmirror\.com: HTTP 503; registry\.npmjs\.org: timeout/u);

  const root = await mkdtemp(join(tmpdir(), "frely-sources-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "frely"); await writeFile(entry, "old");
  const hash = createHash("sha256").update("new").digest("hex");
  const seen: string[] = [];
  const prepared = await prepareStandalone({ method: "standalone", entry, platform: "linux" },
    { version: "1.2.3", sources: [{ kind: "github", baseUrl: "https://github.com/x/v1.2.3" }, { kind: "npm", registry: "https://registry.npmmirror.com", tarballUrl: "https://registry.npmmirror.com/p/-/p-1.2.3.tgz" }] },
    async (url, path) => {
      seen.push(url);
      if (url.startsWith("https://github.com/") || url.endsWith(".sig")) throw new Error("connection reset");
      await writeFile(path, "tgz");
    }, async () => "1.2.3",
    async (_tarball, directory) => {
      await mkdir(join(directory, "package"));
      await writeFile(join(directory, "package", "frely"), "new");
      await writeFile(join(directory, "package", "frely.sha256"), `${hash}  frely\n`);
    });
  assert.deepEqual(seen, ["https://github.com/x/v1.2.3/" + standaloneAsset() + ".sha256", "https://registry.npmmirror.com/p/-/p-1.2.3.tgz"]);
  await prepared.apply(); assert.equal(await readFile(entry, "utf8"), "new");
  await prepared.cleanup();
});

test("GitHub downloads the gzip asset, falls back to the plain executable, and rejects bad archives", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frely-gz-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = [{ kind: "github" as const, baseUrl: "https://github.com/x/v1.2.3" }];
  const prepare = async (name: string, body: string, serve: (url: string, path: string) => Promise<void>, expectedBody = body) => {
    const entry = join(root, name); await writeFile(entry, "old");
    const hash = createHash("sha256").update(expectedBody).digest("hex");
    const seen: string[] = [];
    const prepared = await prepareStandalone({ method: "standalone", entry, platform: "linux" }, { version: "1.2.3", sources }, async (url, path) => {
      seen.push(url.slice(url.lastIndexOf("/") + 1));
      if (url.endsWith(".sig")) throw new Error("404");
      if (url.endsWith(".sha256")) await writeFile(path, `${hash}  frely\n`); else await serve(url, path);
    }, async () => "1.2.3");
    return { entry, prepared, seen };
  };
  const asset = standaloneAsset();
  // .gz served: decompressed, checksum is of the decompressed bytes, the plain file is never requested.
  const gz = await prepare("a", "binary", async (_url, path) => { await writeFile(path, gzipSync("binary")); });
  await gz.prepared.apply(); assert.equal(await readFile(gz.entry, "utf8"), "binary");
  assert.ok(!gz.seen.includes(asset), "no plain download when the .gz is available");
  // .gz missing (release from before gzip assets): the plain executable is used.
  const plain = await prepare("b", "plain", async (url, path) => { if (url.endsWith(".gz")) throw new Error("404"); await writeFile(path, "plain"); });
  await plain.prepared.apply(); assert.equal(await readFile(plain.entry, "utf8"), "plain");
  assert.deepEqual(plain.seen.filter((name) => !name.endsWith(".sig")), [`${asset}.sha256`, `${asset}.gz`, asset]);
  // Hash of the decompressed bytes does not match: rejected, installation untouched.
  await assert.rejects(prepare("c", "other", async (_url, path) => { await writeFile(path, gzipSync("binary")); }, "other"), /checksum mismatch/);
  assert.equal(await readFile(join(root, "c"), "utf8"), "old");
  // Not a gzip stream: rejected.
  await assert.rejects(prepare("d", "x", async (_url, path) => { await writeFile(path, "plain text, not gzip"); }));
});

test("gunzipLimited stops at the output limit", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "frely-bomb-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "bomb.gz"), gzipSync(Buffer.alloc(5 * 1024 * 1024)));
  await assert.rejects(gunzipLimited(join(root, "bomb.gz"), join(root, "out"), 1024 * 1024), /size limit/);
  await assert.rejects(readFile(join(root, "out")), "a partial output must not be left behind");
  await gunzipLimited(join(root, "bomb.gz"), join(root, "ok"), 6 * 1024 * 1024);
  assert.equal((await readFile(join(root, "ok"))).length, 5 * 1024 * 1024);
});

test("a dead login refuses the update before anything changes, so the restart cannot take the computer offline", async () => {
  const { d, calls } = fixture(true);
  d.assertLoginUsable = async () => { throw new Error("This computer's Frely login is no longer valid. Nothing was changed. Run frely login, then frely self update."); };
  await assert.rejects(() => update(() => {}, d), /Run frely login/);
  assert.deepEqual(calls, []);
});

test("a pause that never ends is lifted after the limit instead of refusing commands forever", () => {
  let now = 1_000;
  const gate = new MaintenanceGate(() => now);
  gate.pause();
  now += MaintenanceGate.MAX_PAUSE_MS;
  assert.throws(() => gate.enter(), /preparing an update/);
  now += 1;
  gate.enter()();
  gate.pause();
  assert.throws(() => gate.pause(), /Another update/);
  now += MaintenanceGate.MAX_PAUSE_MS + 1;
  gate.pause();
});
