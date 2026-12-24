import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { cleanupDesktopHelper, runDesktopCommand } from "./desktop-removed.js";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "frely-desktop-removed-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const cacheRoot = join(home, ".local", "share", "frely", "desktop-helper");
  const appPath = join(home, "Applications", "Frely Desktop Helper.app");
  const ocuPath = join(home, "Applications", "Open Computer Use.app");
  const put = async (path: string, value: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  };
  await put(join(ocuPath, "Contents", "MacOS", "open-computer-use"), "ocu");
  const deps = { platform: "darwin" as const, home, root: cacheRoot };
  return { root, home, cacheRoot, appPath, ocuPath, put, deps };
}

test("every link desktop form answers explicitly that desktop takeover was removed", async (t) => {
  const { deps } = await setup(t);
  for (const args of [[], ["on"], ["off"], ["status"], ["bogus"], ["-h"]]) {
    const text = await runDesktopCommand(args, deps);
    assert.match(text, /Desktop takeover has been removed/u, args.join(" "));
    assert.match(text, /Browser takeover and computer use \(including Locked Use\) are still available/u);
    assert.match(text, /System Settings > Privacy & Security/u);
  }
  const json = JSON.parse(await runDesktopCommand(["status", "--json"], deps)) as Record<string, unknown>;
  assert.equal(json.desktopTakeover, "removed");
  assert.equal(json.browserTakeover, "available");
  assert.equal(json.computerUse, "available");
});

test("cleanup removes Frely's own helper app and cache, never Open Computer Use", async (t) => {
  const { cacheRoot, appPath, ocuPath, put, deps } = await setup(t);
  await put(join(appPath, "Contents", "MacOS", "frely-desktop-helper"), "helper");
  await put(join(cacheRoot, "applications.json"),
    JSON.stringify({ appName: "Frely Desktop Helper.app", version: "1.0.0", source: "managed-applications", installedAt: "x" }));
  await put(join(cacheRoot, "Frely Desktop Helper.app", "Contents", "MacOS", "frely-desktop-helper"), "cache");
  await put(join(cacheRoot, "signing", "signing.keychain-db"), "keychain");
  const result = await cleanupDesktopHelper(deps);
  assert.equal(result.keptUserApp, false);
  assert.ok(result.removed.includes(appPath));
  assert.ok(result.removed.includes(cacheRoot));
  await assert.rejects(lstat(appPath));
  await assert.rejects(lstat(cacheRoot));
  assert.equal(await readFile(join(ocuPath, "Contents", "MacOS", "open-computer-use"), "utf8"), "ocu");
  // Idempotent: a second run removes nothing and does not resurrect anything.
  assert.deepEqual(await cleanupDesktopHelper(deps), { removed: [], keptUserApp: false });
});

test("cleanup removes a pre-P1 symlink into Frely's cache", async (t) => {
  const { cacheRoot, appPath, put, deps } = await setup(t);
  const cacheApp = join(cacheRoot, "Frely Desktop Helper.app");
  await put(join(cacheApp, "Contents", "MacOS", "frely-desktop-helper"), "cache");
  await mkdir(dirname(appPath), { recursive: true });
  await symlink(cacheApp, appPath);
  const result = await cleanupDesktopHelper(deps);
  assert.equal(result.keptUserApp, false);
  await assert.rejects(lstat(appPath));
  await assert.rejects(lstat(cacheRoot));
});

test("cleanup leaves a user-owned helper app untouched but still clears Frely's cache", async (t) => {
  const { cacheRoot, appPath, ocuPath, put, deps } = await setup(t);
  await put(join(appPath, "Contents", "MacOS", "frely-desktop-helper"), "user-copy");
  await put(join(cacheRoot, "version"), "1.0.0\n");
  const result = await cleanupDesktopHelper(deps);
  assert.equal(result.keptUserApp, true);
  assert.ok(!result.removed.includes(appPath));
  assert.equal(await readFile(join(appPath, "Contents", "MacOS", "frely-desktop-helper"), "utf8"), "user-copy");
  await assert.rejects(lstat(cacheRoot));
  assert.equal(await readFile(join(ocuPath, "Contents", "MacOS", "open-computer-use"), "utf8"), "ocu");
  const text = await runDesktopCommand(["on"], deps);
  assert.match(text, /was not installed by Frely, so it was left untouched/u);
  assert.equal(await readFile(join(appPath, "Contents", "MacOS", "frely-desktop-helper"), "utf8"), "user-copy");
});

test("cleanup is a no-op off macOS", async (t) => {
  const { cacheRoot, put, deps } = await setup(t);
  await put(join(cacheRoot, "version"), "1.0.0\n");
  assert.deepEqual(await cleanupDesktopHelper({ ...deps, platform: "linux" }), { removed: [], keptUserApp: false });
  assert.equal(await readFile(join(cacheRoot, "version"), "utf8"), "1.0.0\n");
});
