import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { managedOcuBinaryPath } from "./ocu.js";
import { reachableOcuBinary, upgradeManagedOcu } from "./managed-upgrade.js";
import { installOcuRuntime } from "./runtime.js";

const digest = (alg: "sha256" | "sha512", bytes: string | Buffer) => createHash(alg).update(bytes).digest(alg === "sha512" ? "base64" : "hex");
const exec = promisify(execFile);

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "frely-ocu-upgrade-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binRoot = join(root, "cache", "bin");
  const releases = { "0.3.6": { "linux-x64": digest("sha256", "previous-shipped-binary") } };
  const options = { binRoot, pinned: "1.0.0", platform: "linux" as const, arch: "x64", override: null, releases };
  const previous = managedOcuBinaryPath("0.3.6", "linux", binRoot);
  const target = managedOcuBinaryPath("1.0.0", "linux", binRoot);
  const put = async (path: string, value: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value, { mode: 0o755 });
  };
  return { root, options, previous, target, put };
}

test("no install, configured override, unverified old binary and unsupported assets perform no downloads", async (t) => {
  const { options, previous, put } = await setup(t);
  const install = async () => assert.fail("must not download");
  assert.equal(await upgradeManagedOcu({ ...options, install }), "skipped");
  await assert.rejects(lstat(options.binRoot));
  await put(previous, "custom-third-party");
  assert.equal(await upgradeManagedOcu({ ...options, install }), "skipped");
  await put(previous, "previous-shipped-binary");
  assert.equal(await upgradeManagedOcu({ ...options, override: "/custom/ocu", install }), "skipped");
  assert.equal(await upgradeManagedOcu({ ...options, arch: "riscv64", install }), "skipped");
  assert.equal(await upgradeManagedOcu({ ...options, pinned: "0.3.6", install }), "current");
});

test("digest-matching symlinks still do not qualify", { skip: process.platform === "win32" }, async (t) => {
  const { root, options, previous, put } = await setup(t);
  const thirdParty = join(root, "third-party");
  await put(thirdParty, "previous-shipped-binary");
  await mkdir(dirname(previous), { recursive: true });
  await symlink(thirdParty, previous);
  assert.equal(await upgradeManagedOcu({ ...options, install: async () => assert.fail("must not download") }), "skipped");
});

test("pinned tar verification and extraction fail safely then a later upgrade installs and prunes the old runtime", async (t) => {
  const { root, options, previous, target, put } = await setup(t);
  await put(previous, "previous-shipped-binary");
  const staging = join(root, "archive-input");
  const artifact = join(root, "artifact.tgz");
  await put(join(staging, "package", "dist", "linux", "amd64", "open-computer-use"), "next-shipped-binary");
  await exec("tar", ["-czf", artifact, "-C", staging, "package"]);
  const artifactBytes = await readFile(artifact);
  const integrity = `sha512-${digest("sha512", artifactBytes)}`;
  const launch = (payload: Buffer | null) => (binaryPath: string) => installOcuRuntime({
    binaryPath, platform: "linux", arch: "x64", url: "https://fixture.invalid/pinned.tgz", integrity,
    fetchImpl: async () => payload ? new Response(new Uint8Array(payload)) : new Response(null, { status: 503 }),
  });
  for (const payload of [null, Buffer.from("corrupt")]) {
    assert.equal(await upgradeManagedOcu({ ...options, install: launch(payload) }), "kept_previous");
    assert.equal(await reachableOcuBinary(options), previous);
    assert.equal(await readFile(previous, "utf8"), "previous-shipped-binary");
    await assert.rejects(lstat(target));
  }
  const invalidArchive = Buffer.from("not a tar archive");
  assert.equal(await upgradeManagedOcu({
    ...options, install: (binaryPath) => installOcuRuntime({
      binaryPath, platform: "linux", arch: "x64", url: "https://fixture.invalid/pinned.tgz",
      integrity: `sha512-${digest("sha512", invalidArchive)}`,
      fetchImpl: async () => new Response(new Uint8Array(invalidArchive)),
    }),
  }), "kept_previous");
  assert.equal(await reachableOcuBinary(options), previous);
  await assert.rejects(lstat(target));
  const results = await Promise.all([upgradeManagedOcu({ ...options, install: launch(artifactBytes) }), upgradeManagedOcu({ ...options, install: launch(artifactBytes) })]);
  assert.ok(results.every((result) => ["current", "updated"].includes(result)));
  assert.equal(await reachableOcuBinary(options), target);
  assert.equal(await readFile(target, "utf8"), "next-shipped-binary");
  // Superseded managed versions are pruned once the pinned runtime is verified in place.
  await assert.rejects(lstat(previous));
  if (process.platform !== "win32") await chmod(target, 0o755);
});

test("normal daemon restarts attempt only once for that CLI/pin pair; a later explicit update can retry", async (t) => {
  const { options, previous, target, put } = await setup(t);
  await put(previous, "previous-shipped-binary");
  let attempts = 0;
  const failed = async () => { attempts++; throw new Error("offline"); };
  await Promise.all(Array.from({ length: 4 }, () => upgradeManagedOcu({ ...options, oncePerCli: "4.5.6", install: failed })));
  assert.equal(attempts, 1);
  assert.equal(await reachableOcuBinary(options), previous);
  assert.equal(await upgradeManagedOcu({ ...options, install: async (path) => { await put(path, "next"); return path; } }), "updated");
  assert.equal(await reachableOcuBinary(options), target);
});
