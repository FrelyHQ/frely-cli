import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { detectExternalOcu, installOcuShims, verifyExternalOcu, versionCompatible } from "./external.js";
import { pruneManagedOcuVersions, reachableOcuBinary } from "./managed-upgrade.js";
import { managedOcuBinaryPath, OCU_MAC_BUNDLE_ID, OCU_MAC_TEAM_ID } from "./ocu.js";

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "frely-ocu-external-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (path: string, value: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value, { mode: 0o755 });
    await chmod(path, 0o755);
  };
  return { root, put };
}

test("version compatibility needs the pinned major and not older", () => {
  assert.equal(versionCompatible("1.1.7", "1.1.7"), true);
  assert.equal(versionCompatible("1.2.0", "1.1.7"), true);
  assert.equal(versionCompatible("1.1.6", "1.1.7"), false);
  assert.equal(versionCompatible("2.0.0", "1.1.7"), false);
  assert.equal(versionCompatible("0.3.6", "1.1.7"), false);
  assert.equal(versionCompatible("junk", "1.1.7"), false);
});

test("detection finds PATH copies but never Frely shims or the managed copy", async (t) => {
  const { root, put } = await setup(t);
  const home = join(root, "home");
  await put(join(root, "brew", "bin", "open-computer-use"), "external");
  await put(join(home, ".local", "bin", "ocu"), "# frely-managed-shim: open-computer-use\n");
  const found = await detectExternalOcu({ platform: "linux", home, pathEnv: [join(root, "brew", "bin"), join(home, ".local", "bin")].join(";") });
  assert.deepEqual(found.map(c => c.binary), [await realpath(join(root, "brew", "bin", "open-computer-use"))]);
});

test("macOS verification requires the genuine signed bundle and a compatible version", async (t) => {
  const { root, put } = await setup(t);
  const app = join(root, "Open Computer Use.app");
  const binary = join(app, "Contents", "MacOS", "OpenComputerUse");
  await put(binary, "external");
  const run = (signing: string, version: string) => async (command: string) =>
    command.endsWith("codesign") ? signing : version;
  const good = `Identifier=${OCU_MAC_BUNDLE_ID}\nTeamIdentifier=${OCU_MAC_TEAM_ID}\n`;
  const verified = await verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: run(good, "1.1.7\n") });
  assert.equal(verified.version, "1.1.7");
  await assert.rejects(verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: run(`Identifier=com.evil.clone\nTeamIdentifier=${OCU_MAC_TEAM_ID}\n`, "1.1.7") }), /bundle id/);
  await assert.rejects(verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: run(`Identifier=${OCU_MAC_BUNDLE_ID}\nTeamIdentifier=ATTACKER00\n`, "1.1.7") }), /signed by team/);
  await assert.rejects(verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: run(good, "0.3.6") }), /compatible/);
  await assert.rejects(verifyExternalOcu({ binary: join(root, "bare-ocu"), origin: "path" },
    { platform: "darwin", run: run(good, "1.1.7") }), /not inside/);
});

test("shims are installed and updated, but user files are never overwritten", async (t) => {
  const { root, put } = await setup(t);
  const home = join(root, "home");
  await put(join(home, ".local", "bin", "ocu"), "#!/bin/sh\necho mine\n");
  const first = await installOcuShims("/managed/OpenComputerUse", { home, platform: "darwin" });
  assert.deepEqual(first.map(r => r.action), ["skipped-conflict", "installed"]);
  assert.match(await readFile(join(home, ".local", "bin", "ocu"), "utf8"), /echo mine/);
  assert.match(await readFile(join(home, ".local", "bin", "open-computer-use"), "utf8"), /exec "\/managed\/OpenComputerUse" "\$@"/);
  const second = await installOcuShims("/external/OpenComputerUse", { home, platform: "darwin" });
  assert.deepEqual(second.map(r => r.action), ["skipped-conflict", "updated"]);
  assert.match(await readFile(join(home, ".local", "bin", "open-computer-use"), "utf8"), /\/external\/OpenComputerUse/);
});

test("prune removes superseded versions, keeps pinned and a running directory", async (t) => {
  const { root, put } = await setup(t);
  const binRoot = join(root, "bin");
  const digest = createHash("sha256").update("pinned-binary").digest("hex");
  const releases = { "1.1.7": { "linux-x64": digest }, "0.3.6": { "linux-x64": createHash("sha256").update("old").digest("hex") } };
  await put(managedOcuBinaryPath("1.1.7", "linux", binRoot), "pinned-binary");
  await put(managedOcuBinaryPath("0.3.6", "linux", binRoot), "old");
  await put(managedOcuBinaryPath("0.2.0", "linux", binRoot), "older");
  const options = { binRoot, pinned: "1.1.7", platform: "linux" as const, arch: "x64", override: null, releases };
  assert.deepEqual(await pruneManagedOcuVersions({ ...options, isRunning: async dir => dir.endsWith("0.2.0") }), ["0.3.6"]);
  await assert.rejects(lstat(join(binRoot, "0.3.6")));
  assert.ok(await lstat(join(binRoot, "0.2.0")));
  assert.deepEqual(await pruneManagedOcuVersions({ ...options, isRunning: async () => false }), ["0.2.0"]);
});

test("a hash-mismatched pinned binary is not reachable; the verified previous release is", async (t) => {
  const { root, put } = await setup(t);
  const binRoot = join(root, "bin");
  const releases = {
    "1.1.7": { "linux-x64": createHash("sha256").update("genuine").digest("hex") },
    "0.3.6": { "linux-x64": createHash("sha256").update("old").digest("hex") },
  };
  await put(managedOcuBinaryPath("1.1.7", "linux", binRoot), "tampered");
  await put(managedOcuBinaryPath("0.3.6", "linux", binRoot), "old");
  const options = { binRoot, pinned: "1.1.7", platform: "linux" as const, arch: "x64", override: null, releases, choice: { source: "managed" as const } };
  assert.equal(await reachableOcuBinary(options), managedOcuBinaryPath("0.3.6", "linux", binRoot));
  await put(managedOcuBinaryPath("1.1.7", "linux", binRoot), "genuine");
  assert.equal(await reachableOcuBinary(options), managedOcuBinaryPath("1.1.7", "linux", binRoot));
});

test("shims refuse a temporary target binary", async (t) => {
  const { root } = await setup(t);
  const home = join(root, "home");
  const results = await installOcuShims(join(tmpdir(), "ocu-stub"), { home, platform: "darwin" });
  assert.deepEqual(results.map(r => r.action), ["skipped-invalid", "skipped-invalid"]);
});
