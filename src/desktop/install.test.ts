import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DESKTOP_HELPER_VERSION, installDesktopHelper } from "./install.js";

const zip = new Uint8Array([1, 2, 3, 4]);
const digest = createHash("sha256").update(zip).digest("hex");
const onMac = { skip: process.platform !== "darwin" };

function fakeRun(calls: string[][]) {
  return async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (command === "ditto") {
      const bin = join(args[3]!, "Frely Desktop Helper.app", "Contents", "MacOS");
      await mkdir(bin, { recursive: true });
      await writeFile(join(bin, "frely-desktop-helper"), "bin");
    }
    if (command === "openssl" && args[0] === "req") await writeFile(args[args.indexOf("-out") + 1]!, "cert");
    return { stdout: "" };
  };
}

async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "frely-desktop-install-"));
  try { await body(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("a first install makes the signing certificate and clears stale macOS grants for the helper", onMac, () => withRoot(async (root) => {
  const calls: string[][] = [];
  const result = await installDesktopHelper({ root, download: async () => zip, sha256: digest, run: fakeRun(calls) });
  assert.equal(result.installed, true);
  assert.equal((await readFile(join(root, "version"), "utf8")).trim(), DESKTOP_HELPER_VERSION);
  assert.deepEqual(calls.filter(([command]) => command === "tccutil").map((call) => call.slice(1)),
    [["reset", "ScreenCapture", "cloud.frely.desktop-helper"], ["reset", "Accessibility", "cloud.frely.desktop-helper"]]);
}));

test("a reinstall with the same certificate keeps the owner's grants", onMac, () => withRoot(async (root) => {
  await mkdir(join(root, "signing"), { recursive: true });
  await writeFile(join(root, "signing", "signing.keychain-db"), "");
  await writeFile(join(root, "signing", "keychain-password"), "pw\n");
  const calls: string[][] = [];
  await installDesktopHelper({ root, download: async () => zip, sha256: digest, run: fakeRun(calls) });
  assert.equal(calls.some(([command]) => command === "tccutil"), false);
}));

test("a download that does not match the pinned checksum is discarded", onMac, () => withRoot(async (root) => {
  await assert.rejects(installDesktopHelper({ root, download: async () => zip, sha256: "0".repeat(64), run: fakeRun([]) }), /pinned checksum/u);
}));
