import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compareVersions, installOverlay, overlayRoot, pruneOverlay, selectOverlay } from "./app-overlay.js";

async function withExecutable(run: (executable: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "frely-overlay-"));
  try { await run(join(directory, "frely")); } finally { await rm(directory, { recursive: true, force: true }); }
}

test("compareVersions orders numerically", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareVersions("0.52.0", "0.52.1"), -1);
});

test("a newer, intact, compatible overlay is selected", async () => {
  await withExecutable(async (executable) => {
    await installOverlay(executable, Buffer.from("export {};"), { version: "0.53.0", minRuntimeAbi: 1 });
    const chosen = await selectOverlay(executable, "0.52.0", 1);
    assert.equal(chosen?.pointer.version, "0.53.0");
    assert.equal(await readFile(chosen!.path, "utf8"), "export {};");
  });
});

test("an overlay that is not newer, too demanding, tampered with, or missing is ignored", async () => {
  await withExecutable(async (executable) => {
    assert.equal(await selectOverlay(executable, "0.52.0", 1), undefined);
    const pointer = await installOverlay(executable, Buffer.from("export {};"), { version: "0.53.0", minRuntimeAbi: 2 });
    assert.equal(await selectOverlay(executable, "0.52.0", 1), undefined, "needs a newer launcher");
    assert.equal(await selectOverlay(executable, "0.53.0", 2), undefined, "not newer than the compiled-in application");
    assert.equal((await selectOverlay(executable, "0.52.0", 2))?.pointer.version, "0.53.0");
    await writeFile(join(overlayRoot(executable), pointer.file), "tampered");
    assert.equal(await selectOverlay(executable, "0.52.0", 2), undefined);
    await writeFile(join(overlayRoot(executable), "current.json"), "{not json");
    assert.equal(await selectOverlay(executable, "0.52.0", 2), undefined);
  });
});

test("a pointer escaping the overlay directory is rejected", async () => {
  await withExecutable(async (executable) => {
    await installOverlay(executable, Buffer.from("x"), { version: "0.53.0", minRuntimeAbi: 1 });
    await writeFile(join(overlayRoot(executable), "current.json"), JSON.stringify({ version: "0.53.0", file: "../frely", sha256: "0".repeat(64), minRuntimeAbi: 1 }));
    assert.equal(await selectOverlay(executable, "0.52.0", 1), undefined);
  });
});

test("pruneOverlay keeps one version or removes everything", async () => {
  await withExecutable(async (executable) => {
    await installOverlay(executable, Buffer.from("a"), { version: "0.53.0", minRuntimeAbi: 1 });
    await installOverlay(executable, Buffer.from("b"), { version: "0.54.0", minRuntimeAbi: 1 });
    await pruneOverlay(executable, "0.54.0");
    assert.deepEqual((await readdir(overlayRoot(executable))).sort(), ["0.54.0", "current.json"]);
    await pruneOverlay(executable);
    assert.deepEqual(await readdir(overlayRoot(executable)), []);
  });
});
