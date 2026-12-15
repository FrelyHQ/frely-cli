import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DESKTOP_HELPER_VERSION, ensureLocalSigningIdentity, installDesktopHelper, runTool } from "./install.js";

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
    if (command.endsWith("openssl") && args[0] === "req") await writeFile(args[args.indexOf("-out") + 1]!, "cert");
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

test("the certificate is made with the system LibreSSL, never a Homebrew OpenSSL on PATH", onMac, async () => {
  await withRoot(async (root) => {
    const calls: string[][] = [];
    await installDesktopHelper({ root, download: async () => zip, sha256: digest, run: fakeRun(calls) });
    const openssl = calls.map(([command]) => command ?? "").filter((command) => command.endsWith("openssl"));
    assert.ok(openssl.length >= 2);
    assert.deepEqual([...new Set(openssl)], ["/usr/bin/openssl"]);
  });
});

test("a failed tool names itself without printing its arguments", { skip: process.platform === "win32" }, async () => {
  await assert.rejects(runTool("sh", ["-c", "echo bad pkcs12 >&2; exit 3", "sh", "pass:SECRET-VALUE"]), (error: Error) => {
    assert.match(error.message, /^sh -c failed: bad pkcs12$/u);
    assert.doesNotMatch(error.message, /SECRET-VALUE/u);
    return true;
  });
});

test("a real signing identity can be made and found on this Mac", onMac, async () => {
  await withRoot(async (root) => {
    const before = (await runTool("security", ["list-keychains", "-d", "user"])).stdout;
    const { keychain, created } = await ensureLocalSigningIdentity(root);
    try {
      assert.equal(created, true);
      const { stdout } = await runTool("security", ["find-identity", "-p", "codesigning", keychain]);
      assert.match(stdout, /Frely Desktop Helper \(local\)/u);
      assert.equal((await runTool("security", ["list-keychains", "-d", "user"])).stdout, before);
      assert.equal((await ensureLocalSigningIdentity(root)).created, false);
    } finally {
      await runTool("security", ["delete-keychain", keychain]).catch(() => undefined);
    }
  });
});
