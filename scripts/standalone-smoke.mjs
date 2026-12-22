import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const executable = resolve(process.argv[2] ?? `artifacts/frely-${process.platform === "win32" ? "windows" : process.platform}-${process.arch}${process.platform === "win32" ? ".exe" : ""}`);
const directory = await mkdtemp(join(tmpdir(), "frely-standalone-smoke-"));
const run = promisify(execFile);
try {
  const env = { ...process.env, PATH: "", HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: join(directory, "config"),
    FRELY_CREDENTIAL_STORE: "invalid-for-basic-commands", FRELY_NO_BROWSER: "1" };
  delete env.FRELY_CREDENTIAL_KEY;
  delete env.BUN_OPTIONS; delete env.BUN_BE_BUN; delete env.NODE_OPTIONS;
  await writeFile(join(directory, ".env"), "FRELY_RELAY_URL=http://invalid-autoload.example\n");
  await writeFile(join(directory, "bunfig.toml"), 'preload = ["./must-not-load.js"]\n');
  const version = JSON.parse(await readFile("package.json", "utf8")).version;
  assert.equal((await run(executable, ["--version"], { env, cwd: directory, timeout: 10000 })).stdout.trim(), version);
  assert.match((await run(executable, ["--help"], { env, cwd: directory, timeout: 10000 })).stdout, /^ {2}link {2,}/mu);
  const diagnostic = JSON.parse((await run(executable, ["doctor", "--json"], { env, cwd: directory, timeout: 10000 })).stdout);
  assert.equal(diagnostic.ok, true);
  assert.ok(diagnostic.checks.some((check) => check.name === "mcp" && check.ok && /not enabled/i.test(check.detail)));
  // The application bundle replaces the compiled-in application when it is newer, intact and compatible; otherwise the compiled-in one runs.
  // Runs on macOS, Linux and Windows alike, because the loader, paths and import() of an absolute file differ per platform.
  const bundlePath = join(dirname(executable), "frely-app.js");
  const manifest = JSON.parse(await readFile(join(dirname(executable), "app-manifest.json"), "utf8"));
  assert.equal(manifest.version, version);
  const copy = join(directory, basename(executable));
  await copyFile(executable, copy); await chmod(copy, 0o755);
  const overlayDir = join(directory, ".frely-app", "99.0.0");
  await mkdir(overlayDir, { recursive: true });
  const newer = (await readFile(bundlePath, "utf8")).replaceAll(`"${version}"`, '"99.0.0"');
  assert.notEqual(newer, await readFile(bundlePath, "utf8"), "the bundle carries its version");
  await writeFile(join(overlayDir, "app.js"), newer);
  const point = (abi) => writeFile(join(directory, ".frely-app", "current.json"), JSON.stringify({ version: "99.0.0", file: "99.0.0/app.js", sha256: createHash("sha256").update(newer).digest("hex"), minRuntimeAbi: abi }));
  const reported = async () => (await run(copy, ["--version"], { env, cwd: directory, timeout: 10000 })).stdout.trim();
  await point(manifest.minRuntimeAbi);
  assert.equal(await reported(), "99.0.0", "the overlay application runs");
  await point(manifest.minRuntimeAbi + 1);
  assert.equal(await reported(), version, "an overlay that needs a newer launcher is ignored");
  await point(manifest.minRuntimeAbi);
  await writeFile(join(overlayDir, "app.js"), `${newer}\n// tampered`);
  assert.equal(await reported(), version, "a tampered overlay is ignored");
  const size = (await stat(executable)).size;
  if (process.env.GITHUB_ACTIONS && basename(executable) === "frely-linux-x64") assert.ok(size < 120 * 1024 * 1024, `frely-linux-x64 is ${size} bytes`);
  console.log(`Standalone smoke passed (${process.platform}/${process.arch}): no Node/npm/Bun on PATH, no keyring, no config autoload.`);
} finally { await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } // Windows: the antivirus scan of the freshly copied executable can hold it for a moment
