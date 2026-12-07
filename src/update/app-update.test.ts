import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { gunzipLimited } from "./update.js";
import { prepareAppUpdate, type AppUpdateDependencies } from "./app-update.js";
import { overlayRoot, selectOverlay } from "../app-overlay.js";

const BUNDLE = "export const app = true;";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const release = { version: "1.2.3", sources: [{ kind: "github" as const, baseUrl: "https://example.invalid/v1.2.3" }] };

async function fixture(t: test.TestContext, overrides: Partial<{ manifest: unknown; checksum: string; bundle: string; reported: string; abi: number | undefined; missing: string[]; githubMissing: boolean; npmMissing: boolean }> = {}) {
  const root = await mkdtemp(join(tmpdir(), "frely-app-update-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entry = join(root, "frely"); await writeFile(entry, "runtime");
  const requested: string[] = [];
  const files: Record<string, string | Buffer> = {
    "app-manifest.json": JSON.stringify(overrides.manifest ?? { version: "1.2.3", minRuntimeAbi: 1, sha256: hash(BUNDLE) }),
    "frely-app.js.sha256": overrides.checksum ?? `${hash(BUNDLE)}  frely-app.js\n`,
    "frely-app.js.gz": gzipSync(overrides.bundle ?? BUNDLE),
  };
  const deps: AppUpdateDependencies = {
    fetchFile: async (url, path) => {
      const name = url.split("/").pop()!; requested.push(url);
      if (url.endsWith(".tgz")) { if (overrides.npmMissing) throw new Error("404"); await writeFile(path, "tarball"); return; }
      if (overrides.githubMissing || overrides.missing?.includes(name) || !(name in files)) throw new Error("404");
      await writeFile(path, files[name]!);
    },
    gunzip: gunzipLimited,
    // The npm package carries the plain bundle, its checksum and the manifest under package/.
    unpack: async (_tarball, directory) => {
      await mkdir(join(directory, "package"));
      await writeFile(join(directory, "package", "frely-app.js"), overrides.bundle ?? BUNDLE);
      await writeFile(join(directory, "package", "frely-app.js.sha256"), overrides.checksum ?? `${hash(BUNDLE)}  frely-app.js\n`);
      await writeFile(join(directory, "package", "app-manifest.json"), files["app-manifest.json"]!);
    },
    probe: async () => overrides.reported ?? "1.2.3",
    abi: "abi" in overrides ? overrides.abi : 1,
  };
  return { root, entry, deps, requested, installation: { method: "standalone" as const, entry, platform: "linux" as const } };
}

test("a compatible release is installed as an application bundle only and the previous one can be restored", async (t) => {
  const f = await fixture(t);
  const prepared = await prepareAppUpdate(f.installation, release, f.deps);
  assert.ok(prepared);
  assert.equal(await selectOverlay(f.entry, "1.0.0", 1), undefined, "nothing changes before apply");
  assert.equal(await readFile(f.entry, "utf8"), "runtime");
  await prepared.apply();
  const chosen = await selectOverlay(f.entry, "1.0.0", 1);
  assert.equal(chosen?.pointer.version, "1.2.3"); assert.equal(await readFile(chosen!.path, "utf8"), BUNDLE);
  assert.equal(await readFile(f.entry, "utf8"), "runtime", "the runtime is untouched");
  await prepared.restore();
  assert.equal(await selectOverlay(f.entry, "1.0.0", 1), undefined);
  await prepared.cleanup();
  assert.deepEqual((await readdir(f.root)).sort(), [".frely-app", "frely"]);
  assert.ok(overlayRoot(f.entry));
});

test("the update falls back to a full download when the bundle cannot be used", async (t) => {
  const cases: [string, Parameters<typeof fixture>[1]][] = [
    ["release without a bundle anywhere", { githubMissing: true, npmMissing: true }],
    ["bundle needing a newer runtime", { manifest: { version: "1.2.3", minRuntimeAbi: 2, sha256: hash(BUNDLE) } }],
    ["manifest for another version", { manifest: { version: "1.2.2", minRuntimeAbi: 1, sha256: hash(BUNDLE) } }],
    ["checksum mismatch", { bundle: "export const app = false;" }],
    ["bundle that reports another version", { reported: "1.2.2" }],
    ["not a compiled installation", { abi: undefined }],
  ];
  for (const [name, overrides] of cases) {
    const f = await fixture(t, overrides);
    assert.equal(await prepareAppUpdate(f.installation, release, f.deps), undefined, name);
    assert.deepEqual(await readdir(f.root), ["frely"], `${name}: nothing is left behind`);
  }
});

test("when GitHub has no bundle the npm package supplies it, and it must still verify", async (t) => {
  const f = await fixture(t, { githubMissing: true });
  const prepared = await prepareAppUpdate(f.installation, release, f.deps);
  assert.ok(prepared);
  assert.ok(f.requested.some((url) => url.includes("@frelyhq/cli-app/-/cli-app-1.2.3.tgz")));
  await prepared.apply();
  assert.equal((await selectOverlay(f.entry, "1.0.0", 1))?.pointer.version, "1.2.3");
  const wrong = await fixture(t, { githubMissing: true, bundle: "export const app = false;" });
  assert.equal(await prepareAppUpdate(wrong.installation, release, wrong.deps), undefined);
});

test("a signature that does not verify refuses the bundle", async (t) => {
  const f = await fixture(t);
  f.deps.signing = { keys: ["MCowBQYDK2VwAyEAscGPjFjF0aLjuqYcsMNgVTQpno_wSRpewf6lhAl8nc8"], required: true };
  assert.equal(await prepareAppUpdate(f.installation, release, f.deps), undefined);
});

test("FRELY_UPDATE_FULL forces the full download", async (t) => {
  const f = await fixture(t);
  process.env.FRELY_UPDATE_FULL = "1";
  t.after(() => { delete process.env.FRELY_UPDATE_FULL; });
  assert.equal(await prepareAppUpdate(f.installation, release, f.deps), undefined);
});
