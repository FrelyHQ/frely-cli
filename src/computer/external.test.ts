import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  describeOcuRuntime, detectExternalOcu, ensureExternalOcuBinary, removeOcuShims,
  resolveExternalOcuBinary, verifyExternalOcu, versionCompatible,
} from "./external.js";
import { OCU_MAC_BUNDLE_ID, OCU_MAC_TEAM_ID, OcuNotInstalledError } from "./ocu.js";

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

const goodSigning = `Identifier=${OCU_MAC_BUNDLE_ID}\nTeamIdentifier=${OCU_MAC_TEAM_ID}\n`;
const fakeRun = (signing: string, version: string) => async (command: string) =>
  command.endsWith("codesign") ? signing : version;

test("version compatibility needs the verified major and not older than the floor", () => {
  assert.equal(versionCompatible("1.1.7", "1.1.7"), true);
  assert.equal(versionCompatible("1.2.0", "1.1.7"), true);
  assert.equal(versionCompatible("1.1.6", "1.1.7"), false);
  assert.equal(versionCompatible("2.0.0", "1.1.7"), false);
  assert.equal(versionCompatible("0.3.6", "1.1.7"), false);
  assert.equal(versionCompatible("junk", "1.1.7"), false);
});

test("detection finds PATH copies but never Frely shims or the legacy managed cache", async (t) => {
  const { root, put } = await setup(t);
  const home = join(root, "home");
  const binRoot = join(root, "legacy-bin");
  await put(join(root, "brew", "bin", "open-computer-use"), "external");
  await put(join(home, ".local", "bin", "ocu"), "#!/bin/sh\n# frely-managed-shim: open-computer-use\nexec \"/legacy/OpenComputerUse\" \"$@\"\n");
  await put(join(home, ".local", "bin", "open-computer-use"), "user-copy");
  await put(join(binRoot, "1.1.7", "open-computer-use"), "legacy-managed");
  const found = await detectExternalOcu({
    platform: "linux", home, binRoot,
    pathEnv: [join(root, "brew", "bin"), join(home, ".local", "bin"), join(binRoot, "1.1.7")].join(";"),
  });
  assert.deepEqual(found.map(c => c.binary).sort(), [
    await realpath(join(root, "brew", "bin", "open-computer-use")),
    await realpath(join(home, ".local", "bin", "open-computer-use")),
  ].sort());
});

test("macOS verification requires the genuine signed bundle and a compatible version", async (t) => {
  const { root, put } = await setup(t);
  const app = join(root, "Open Computer Use.app");
  const binary = join(app, "Contents", "MacOS", "OpenComputerUse");
  await put(binary, "external");
  const verified = await verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: fakeRun(goodSigning, "1.1.7\n") });
  assert.equal(verified.version, "1.1.7");
  await assert.rejects(verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: fakeRun(`Identifier=com.evil.clone\nTeamIdentifier=${OCU_MAC_TEAM_ID}\n`, "1.1.7") }), /bundle id/);
  await assert.rejects(verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: fakeRun(`Identifier=${OCU_MAC_BUNDLE_ID}\nTeamIdentifier=ATTACKER00\n`, "1.1.7") }), /signed by team/);
  await assert.rejects(verifyExternalOcu({ binary, appPath: app, origin: "applications" },
    { platform: "darwin", run: fakeRun(goodSigning, "1.1.6") }), /compatible 1\.1\.7/);
  await assert.rejects(verifyExternalOcu({ binary: join(root, "bare-ocu"), origin: "path" },
    { platform: "darwin", run: fakeRun(goodSigning, "1.1.7") }), /not inside an Open Computer Use\.app bundle.*npm i -g open-computer-use/su);
});

test("no external copy is an explicit not-installed state with official guidance, never a download", async (t) => {
  const { root } = await setup(t);
  const deps = { platform: "linux" as const, home: join(root, "home"), pathEnv: "", override: null, choice: null };
  const runtime = await describeOcuRuntime(deps);
  assert.equal(runtime.source, "none");
  assert.equal(runtime.installed, false);
  assert.match(runtime.guidance ?? "", /npm i -g open-computer-use/u);
  assert.match(runtime.guidance ?? "", /brew tap ifuryst\/open-computer-use/u);
  assert.equal(await resolveExternalOcuBinary(deps), null);
  await assert.rejects(ensureExternalOcuBinary(deps), (error: unknown) =>
    error instanceof OcuNotInstalledError && /not installed/u.test(error.message) && /never downloads/u.test(error.message));
});

test("a discovered external copy is verified and reported; an unverifiable one is not run", async (t) => {
  const { root, put } = await setup(t);
  const home = join(root, "home");
  const binary = join(root, "bin", "open-computer-use");
  await put(binary, "external");
  const base = { platform: "linux" as const, home, pathEnv: join(root, "bin") + ";", override: null, choice: null };
  const ok = await describeOcuRuntime({ ...base, run: async () => "open-computer-use 1.1.7" });
  assert.equal(ok.source, "external");
  assert.equal(ok.installed, true);
  assert.equal(ok.version, "1.1.7");
  assert.equal(ok.binary, await realpath(binary));
  const old = await describeOcuRuntime({ ...base, run: async () => "open-computer-use 0.3.6" });
  assert.equal(old.source, "none");
  assert.equal(old.installed, false);
  assert.match(old.detail ?? "", /compatible 1\.1\.7/u);
});

test("a pinned copy is re-verified on every read; a replaced binary is refused", async (t) => {
  const { root, put } = await setup(t);
  const app = join(root, "Open Computer Use.app");
  const binary = join(app, "Contents", "MacOS", "OpenComputerUse");
  await put(binary, "external");
  const choice = { source: "external" as const, binary, appPath: app, version: "1.1.7" };
  const base = { platform: "darwin" as const, home: join(root, "home"), pathEnv: "", override: null, choice };
  const ok = await describeOcuRuntime({ ...base, run: fakeRun(goodSigning, "1.1.7") });
  assert.equal(ok.installed, true);
  assert.equal(ok.pinned, true);
  const swapped = await describeOcuRuntime({
    ...base, run: fakeRun(`Identifier=${OCU_MAC_BUNDLE_ID}\nTeamIdentifier=ATTACKER00\n`, "1.1.7"),
  });
  assert.equal(swapped.installed, false);
  assert.equal(swapped.source, "none");
  assert.match(swapped.detail ?? "", /signed by team/u);
});

test("cleanup removes only shims an older Frely wrote, never a user's own command", async (t) => {
  const { root, put } = await setup(t);
  const home = join(root, "home");
  await put(join(home, ".local", "bin", "ocu"), "#!/bin/sh\necho mine\n");
  await put(join(home, ".local", "bin", "open-computer-use"),
    "#!/bin/sh\n# frely-managed-shim: open-computer-use\nexec \"/legacy/OpenComputerUse\" \"$@\"\n");
  const removed = await removeOcuShims({ home });
  assert.deepEqual(removed, [join(home, ".local", "bin", "open-computer-use")]);
  assert.match(await readFile(join(home, ".local", "bin", "ocu"), "utf8"), /echo mine/);
});
