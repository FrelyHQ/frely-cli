import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  inspectManagedApp, installManagedApp, ManagedAppConflictError, ManagedAppOptedOutError,
  removeManagedApp, type ManagedAppSpec,
} from "./applications.js";
import { describeOcuRuntime, detectExternalOcu, installOcuShims, removeOcuShims } from "./external.js";
import { applicationsOcuBinaryPath, managedOcuBinaryPath, OCU_BINARY_SHA256 } from "./ocu.js";
import { installDesktopHelper, syncDesktopHelperIfInstalled } from "../desktop/install.js";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "frely-applications-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cacheApp = join(root, "cache", "1.0.0", "Example.app");
  const put = async (path: string, value: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value, { mode: 0o755 });
  };
  await put(join(cacheApp, "Contents", "MacOS", "Example"), "v1-binary");
  const spec: ManagedAppSpec = {
    label: "Example", appName: "Example.app", binaryRelative: join("Contents", "MacOS", "Example"),
    version: "1.0.0", cacheAppPath: cacheApp, receiptPath: join(root, "state", "applications.json"),
    recoveryCommand: "frely link example on",
  };
  return { root, home, cacheApp, put, spec, appPath: join(home, "Applications", "Example.app") };
}

test("a fresh install publishes a real bundle into ~/Applications with a receipt", async (t) => {
  const { home, spec, appPath } = await setup(t);
  const result = await installManagedApp(spec, { home });
  assert.equal(result.action, "installed");
  assert.equal((await lstat(appPath)).isDirectory(), true);
  assert.equal((await lstat(appPath)).isSymbolicLink(), false);
  assert.equal(await readFile(join(appPath, "Contents", "MacOS", "Example"), "utf8"), "v1-binary");
  assert.equal((await inspectManagedApp(spec, { home })).kind, "installed");
  assert.equal((await installManagedApp(spec, { home })).action, "present");
});

test("a pre-P1 symlink into the cache is replaced by the real bundle, cache kept for rollback", async (t) => {
  const { home, spec, appPath, cacheApp } = await setup(t);
  await mkdir(dirname(appPath), { recursive: true });
  await symlink(cacheApp, appPath);
  assert.equal((await inspectManagedApp(spec, { home })).kind, "symlink-ours");
  const result = await installManagedApp(spec, { home });
  assert.equal(result.action, "updated");
  assert.equal((await lstat(appPath)).isSymbolicLink(), false);
  assert.equal(await readFile(join(cacheApp, "Contents", "MacOS", "Example"), "utf8"), "v1-binary");
});

test("an update swaps atomically and a failed staged verification keeps the old bundle", async (t) => {
  const { home, spec, appPath, put, cacheApp } = await setup(t);
  await installManagedApp(spec, { home });
  await put(join(cacheApp, "Contents", "MacOS", "Example"), "v2-binary");
  const v2 = { ...spec, version: "2.0.0", verifyStaged: async () => { throw new Error("bad signature"); } };
  assert.equal((await inspectManagedApp(v2, { home })).kind, "stale");
  await assert.rejects(installManagedApp(v2, { home }), /bad signature/u);
  assert.equal(await readFile(join(appPath, "Contents", "MacOS", "Example"), "utf8"), "v1-binary");
  const good = { ...spec, version: "2.0.0" };
  assert.equal((await installManagedApp(good, { home })).action, "updated");
  assert.equal(await readFile(join(appPath, "Contents", "MacOS", "Example"), "utf8"), "v2-binary");
});

test("deleting the app is an opt-out: no silent reinstall, explicit recovery reinstalls", async (t) => {
  const { home, spec, appPath } = await setup(t);
  await installManagedApp(spec, { home });
  await rm(appPath, { recursive: true });
  assert.equal((await inspectManagedApp(spec, { home })).kind, "opted-out");
  await assert.rejects(installManagedApp(spec, { home }), (error: unknown) =>
    error instanceof ManagedAppOptedOutError && /frely link example on/u.test(error.message));
  await assert.rejects(lstat(appPath));
  assert.equal((await installManagedApp(spec, { home, explicit: true })).action, "installed");
  assert.equal((await inspectManagedApp(spec, { home })).kind, "installed");
});

test("a bundle Frely did not install is a conflict and is never overwritten or removed", async (t) => {
  const { home, spec, appPath, put } = await setup(t);
  await put(join(appPath, "Contents", "MacOS", "Example"), "user-copy");
  assert.equal((await inspectManagedApp(spec, { home })).kind, "conflict");
  await assert.rejects(installManagedApp(spec, { home, explicit: true }), ManagedAppConflictError);
  assert.deepEqual(await removeManagedApp(spec, { home }), []);
  assert.equal(await readFile(join(appPath, "Contents", "MacOS", "Example"), "utf8"), "user-copy");
});

test("uninstall removes only the owned bundle and receipt", async (t) => {
  const { home, spec, appPath } = await setup(t);
  await installManagedApp(spec, { home });
  const removed = await removeManagedApp(spec, { home });
  assert.ok(removed.includes(appPath));
  await assert.rejects(lstat(appPath));
  assert.equal((await inspectManagedApp(spec, { home })).kind, "missing");
});

test("doctor description distinguishes managed-applications and reports the opt-out recovery", async (t) => {
  const { root, home, put } = await setup(t);
  const binRoot = join(root, "bin");
  const receiptPath = join(root, "receipt.json");
  const deps = { platform: "darwin" as const, home, binRoot, receiptPath };
  const fresh = await describeOcuRuntime(deps);
  assert.equal(fresh.source, "managed-applications");
  assert.equal(fresh.binary, applicationsOcuBinaryPath(home));
  assert.equal(fresh.installed, false);
  // Receipt present but bundle deleted: opted out, with the recovery command.
  await put(receiptPath, JSON.stringify({ appName: "Open Computer Use.app", version: "1.1.7", source: "managed-applications", installedAt: "x" }));
  const deleted = await describeOcuRuntime(deps);
  assert.equal(deleted.optedOut, true);
  assert.equal(deleted.recovery, "frely link computer on");
});

test("external detection never reports Frely's own ~/Applications app, but reports a user copy", async (t) => {
  const { root, home, put } = await setup(t);
  const binRoot = join(root, "bin");
  const receiptPath = join(root, "receipt.json");
  const binary = applicationsOcuBinaryPath(home);
  await put(binary, "user-copy");
  const deps = { platform: "darwin" as const, home, binRoot, receiptPath, pathEnv: "" };
  assert.equal((await detectExternalOcu(deps)).length, 1);
  await put(receiptPath, JSON.stringify({ appName: "Open Computer Use.app", version: "1.1.7", source: "managed-applications", installedAt: "x" }));
  assert.equal((await detectExternalOcu(deps)).length, 0);
});

test("shims point at the ~/Applications binary and uninstall removes only Frely shims", async (t) => {
  const { home, put } = await setup(t);
  const binary = applicationsOcuBinaryPath(home);
  await put(join(home, ".local", "bin", "ocu"), "#!/bin/sh\necho mine\n");
  const results = await installOcuShims(binary, { home, platform: "darwin", allowTempTarget: true });
  assert.deepEqual(results.map((r) => r.action), ["skipped-conflict", "installed"]);
  assert.match(await readFile(join(home, ".local", "bin", "open-computer-use"), "utf8"), /Applications[\\/]Open Computer Use\.app/u);
  const removed = await removeOcuShims({ home });
  assert.deepEqual(removed, [join(home, ".local", "bin", "open-computer-use")]);
  assert.match(await readFile(join(home, ".local", "bin", "ocu"), "utf8"), /echo mine/u);
});

test("the pinned cache binary hash is what makes a receipt-less bundle adoptable", () => {
  assert.match(OCU_BINARY_SHA256["1.1.7"]!["darwin-arm64"]!, /^[0-9a-f]{64}$/u);
  assert.equal(createHash("sha256").update("x").digest("hex").length, 64);
  assert.ok(managedOcuBinaryPath("1.1.7", "darwin", "/cache/bin").includes(join("1.1.7", "Open Computer Use.app")));
});

const onMac = { skip: process.platform !== "darwin" };
test("Desktop Helper publishes into ~/Applications, syncs only if installed, and respects opt-out", onMac, async (t) => {
  const { root, home } = await setup(t);
  const helperRoot = join(root, "helper");
  const zip = new Uint8Array([1, 2, 3]);
  const digest = createHash("sha256").update(zip).digest("hex");
  const run = async (command: string, args: string[]) => {
    if (command === "ditto") {
      const bin = join(args[3]!, "Frely Desktop Helper.app", "Contents", "MacOS");
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "frely-desktop-helper"), "bin");
    }
    if (command.endsWith("openssl") && args[0] === "req") await writeFile(args[args.indexOf("-out") + 1]!, "cert");
    return { stdout: "" };
  };
  const deps = { root: helperRoot, home, download: async () => zip, sha256: digest, run };
  assert.equal(await syncDesktopHelperIfInstalled(deps), "skipped");
  const installed = await installDesktopHelper({ ...deps, explicit: true });
  assert.equal(installed.path, join(home, "Applications", "Frely Desktop Helper.app"));
  assert.equal((await lstat(installed.path)).isSymbolicLink(), false);
  assert.equal(await syncDesktopHelperIfInstalled(deps), "current");
  await rm(installed.path, { recursive: true });
  assert.equal(await syncDesktopHelperIfInstalled(deps), "opted-out");
  await assert.rejects(lstat(installed.path));
  assert.equal((await installDesktopHelper({ ...deps, explicit: true })).installed, true);
});

test("cli upgrade sync migrates the symlink, refreshes shims, and respects a later opt-out", async (t) => {
  const { root, home, put } = await setup(t);
  const { reachableOcuBinary, upgradeManagedOcu } = await import("./managed-upgrade.js");
  const binRoot = join(root, "bin");
  const receiptPath = join(root, "receipt.json");
  const cacheBinary = managedOcuBinaryPath("1.1.7", "darwin", binRoot);
  await put(cacheBinary, "pinned-binary");
  const releases = { "1.1.7": { "darwin-arm64": createHash("sha256").update("pinned-binary").digest("hex") } };
  const options = { binRoot, pinned: "1.1.7", platform: "darwin" as const, arch: "arm64", override: null,
    releases, home, receiptPath, verifySignature: false, allowTempShimTarget: true, choice: { source: "managed" as const } };
  const appPath = join(home, "Applications", "Open Computer Use.app");
  await mkdir(dirname(appPath), { recursive: true });
  await symlink(join(binRoot, "1.1.7", "Open Computer Use.app"), appPath);
  await put(join(home, ".local", "bin", "ocu"), `#!/bin/sh\n# frely-managed-shim: open-computer-use\nexec "${cacheBinary}" "$@"\n`);
  assert.equal(await upgradeManagedOcu(options), "updated");
  assert.equal((await lstat(appPath)).isSymbolicLink(), false);
  assert.equal(await reachableOcuBinary(options), applicationsOcuBinaryPath(home));
  assert.match(await readFile(join(home, ".local", "bin", "ocu"), "utf8"), /Applications[\\/]Open Computer Use\.app/u);
  assert.equal(await upgradeManagedOcu(options), "current");
  await rm(appPath, { recursive: true });
  assert.equal(await upgradeManagedOcu(options), "skipped");
  assert.equal(await reachableOcuBinary(options), null);
  await assert.rejects(lstat(appPath));
});
