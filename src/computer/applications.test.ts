import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { inspectManagedApp, removeManagedApp, type ManagedAppSpec } from "./applications.js";
import { describeOcuRuntime, detectExternalOcu } from "./external.js";
import { applicationsOcuBinaryPath, LEGACY_OCU_BINARY_SHA256 } from "./ocu.js";

/**
 * Legacy-bundle recognition only: Frely installs no app bundles any more.
 * These tests pin that a bundle an older Frely installed is recognised as
 * Frely's (never reported as a user-installed external copy, removable by
 * uninstall) while the owner's own copy is left alone and discoverable.
 */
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
    recoveryCommand: "frely link computer runtime use external",
  };
  return { root, home, cacheApp, put, spec, appPath: join(home, "Applications", "Example.app") };
}

const receipt = (appName: string, version: string) =>
  JSON.stringify({ appName, version, source: "managed-applications", installedAt: "x" });

test("a bundle with Frely's receipt inspects as owned and uninstall removes exactly it", async (t) => {
  const { home, spec, appPath, put } = await setup(t);
  await put(join(appPath, "Contents", "MacOS", "Example"), "v1-binary");
  await put(spec.receiptPath, receipt("Example.app", "1.0.0"));
  const state = await inspectManagedApp(spec, { home });
  assert.equal(state.kind, "installed");
  assert.equal(state.owned, true);
  const removed = await removeManagedApp(spec, { home });
  assert.ok(removed.includes(appPath));
  await assert.rejects(lstat(appPath));
  assert.equal((await inspectManagedApp(spec, { home })).kind, "missing");
});

test("a pre-P1 symlink into the legacy cache is recognised as Frely's", async (t) => {
  const { home, spec, appPath, cacheApp } = await setup(t);
  await mkdir(dirname(appPath), { recursive: true });
  await symlink(cacheApp, appPath);
  const state = await inspectManagedApp(spec, { home });
  assert.equal(state.kind, "symlink-ours");
  assert.equal(state.owned, true);
});

test("a deleted legacy bundle is opted-out and nothing reinstalls it", async (t) => {
  const { home, spec, put } = await setup(t);
  await put(spec.receiptPath, receipt("Example.app", "1.0.0"));
  const state = await inspectManagedApp(spec, { home });
  assert.equal(state.kind, "opted-out");
  assert.deepEqual(await removeManagedApp(spec, { home }), [spec.receiptPath]);
});

test("a bundle Frely did not install is a conflict and is never removed", async (t) => {
  const { home, spec, appPath, put } = await setup(t);
  await put(join(appPath, "Contents", "MacOS", "Example"), "user-copy");
  const state = await inspectManagedApp(spec, { home });
  assert.equal(state.kind, "conflict");
  assert.equal(state.owned, false);
  assert.deepEqual(await removeManagedApp(spec, { home }), []);
  assert.equal(await readFile(join(appPath, "Contents", "MacOS", "Example"), "utf8"), "user-copy");
});

test("doctor description reports not-installed with guidance when only a legacy bundle was deleted", async (t) => {
  const { root, home, put } = await setup(t);
  const deps = {
    platform: "darwin" as const, home, binRoot: join(root, "bin"),
    receiptPath: join(root, "receipt.json"), pathEnv: "", override: null, choice: null, systemAppPath: null,
  };
  const fresh = await describeOcuRuntime(deps);
  assert.equal(fresh.source, "none");
  assert.equal(fresh.installed, false);
  assert.match(fresh.guidance ?? "", /npm i -g open-computer-use/u);
  // Receipt present but bundle deleted: still just not installed — the
  // recovery is installing OCU externally, never a Frely reinstall.
  await put(deps.receiptPath, receipt("Open Computer Use.app", "1.1.7"));
  const deleted = await describeOcuRuntime(deps);
  assert.equal(deleted.source, "none");
  assert.equal(deleted.installed, false);
  assert.match(deleted.guidance ?? "", /runtime use external/u);
});

test("external detection never reports Frely's own ~/Applications app, but reports a user copy", async (t) => {
  const { root, home, put } = await setup(t);
  const receiptPath = join(root, "receipt.json");
  await put(applicationsOcuBinaryPath(home), "user-copy");
  const deps = { platform: "darwin" as const, home, binRoot: join(root, "bin"), receiptPath, pathEnv: "", systemAppPath: null };
  assert.equal((await detectExternalOcu(deps)).length, 1);
  await put(receiptPath, receipt("Open Computer Use.app", "1.1.7"));
  assert.equal((await detectExternalOcu(deps)).length, 0);
});

test("legacy binary hashes remain only as identification pins", () => {
  assert.match(LEGACY_OCU_BINARY_SHA256["1.1.7"]!["darwin-arm64"]!, /^[0-9a-f]{64}$/u);
});
