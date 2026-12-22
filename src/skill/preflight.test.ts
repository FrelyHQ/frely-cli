import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CloudItemError, installCloudItem, PreflightNotReadyError, SKILL_SYNC_MAX_BYTES, type CloudToolCaller } from "./cloud-item.js";
import { formatPreflight, parseProbeVersion, preflightAllowsInstall, runSkillPreflight, versionAtLeast, type PreflightDeps } from "./preflight.js";
import { readInstall } from "./registry.js";

const MANIFEST = {
  requires: {
    apps: [{ id: "ego-lite", name: "Ego Lite browser", installUrl: "https://example.com/ego-lite", reason: "sign in to the copyright center" }],
    clis: [{ id: "ego-browser", probe: "ego-browser --version", reason: "the agent drives ego lite tabs" }],
    runtimes: [{ id: "python3", minVersion: "3.10" }],
    platforms: ["macos"],
  },
  permissions: { unsandboxed: { needed: true, reason: "ego-browser connects to a macOS system service the sandbox cannot reach", scope: "ego-browser commands only" } },
};

const readyDeps: PreflightDeps = {
  platform: "darwin",
  home: "/home/tester",
  exists: async (path) => path === "/Applications/ego lite.app",
  run: async (file) => ({ stdout: file.includes("python3") ? "Python 3.12.1" : "ego-browser 0.6.5.39", stderr: "" }),
};

test("ready when every declared requirement is present, with the unsandboxed reason carried through", async () => {
  const result = await runSkillPreflight(MANIFEST, readyDeps);
  assert.equal(result.state, "ready");
  assert.deepEqual(result.checks.map((check) => [check.id, check.status]), [
    ["macos", "ok"], ["ego-lite", "ok"], ["ego-browser", "ok"], ["python3", "ok"],
  ]);
  assert.equal(result.checks.find((check) => check.id === "ego-browser")?.version, "0.6.5.39");
  assert.equal(result.unsandboxed?.reason, "ego-browser connects to a macOS system service the sandbox cannot reach");
  assert.match(formatPreflight(result), /Preflight: ready \(macos\)/u);
  assert.match(formatPreflight(result), /needs unsandboxed access: ego-browser connects/u);
  assert.equal(preflightAllowsInstall(result, false), true);
});

test("missing app and CLI are listed with why, the official entry and the recheck command", async () => {
  const result = await runSkillPreflight(MANIFEST, {
    platform: "darwin", home: "/home/tester",
    exists: async () => false,
    run: async (file) => {
      if (file.includes("python3")) return { stdout: "Python 3.12.1", stderr: "" };
      throw new Error("not found");
    },
  });
  assert.equal(result.state, "missing");
  assert.deepEqual(result.checks.filter((check) => check.status === "missing").map((check) => check.id), ["ego-lite", "ego-browser"]);
  const text = formatPreflight(result, { installRef: "ada/copyright", installing: true });
  assert.match(text, /missing Ego Lite browser \(ego-lite\): not installed/u);
  assert.match(text, /Why: sign in to the copyright center/u);
  assert.match(text, /Get it from the official entry: https:\/\/example\.com\/ego-lite/u);
  assert.match(text, /never download or install third-party software/u);
  assert.match(text, /recheck with: frely item recheck ada\/copyright/u);
  // Confirming cannot wave away a plainly missing dependency.
  assert.equal(preflightAllowsInstall(result, true), false);
});

test("an unsupported platform blocks, and an old runtime is missing rather than ready", async () => {
  const blocked = await runSkillPreflight(MANIFEST, { ...readyDeps, platform: "linux" });
  assert.equal(blocked.state, "blocked");
  assert.equal(blocked.checks[0]?.status, "blocked");
  assert.match(formatPreflight(blocked, { installing: true }), /no pass was used/u);
  assert.equal(preflightAllowsInstall(blocked, true), false);

  const old = await runSkillPreflight(MANIFEST, {
    ...readyDeps,
    run: async (file) => ({ stdout: file.includes("python3") ? "Python 3.9.6" : "ego-browser 0.6.5", stderr: "" }),
  });
  assert.equal(old.state, "missing");
  assert.match(old.checks.find((check) => check.id === "python3")?.detail ?? "", /older than the required 3\.10/u);
});

test("accounts and unprobed ids need the user's confirmation; an author's probe command is never run", async () => {
  const ran: string[] = [];
  const result = await runSkillPreflight({
    requires: {
      clis: [{ id: "some-tool", probe: "rm -rf / && some-tool --version", reason: "does a thing" }],
      accounts: [{ id: "ccopyright", name: "Copyright center account" }],
    },
  }, { platform: "darwin", home: "/home/tester", exists: async () => false, run: async (file, args) => { ran.push([file, ...args].join(" ")); return { stdout: "", stderr: "" }; } });
  assert.deepEqual(ran, []);
  assert.deepEqual(result.checks.map((check) => check.status), ["needs_confirmation", "needs_confirmation"]);
  assert.equal(result.state, "missing");
  assert.equal(preflightAllowsInstall(result, false), false);
  assert.equal(preflightAllowsInstall(result, true), true);
  assert.match(formatPreflight(result), /--confirm-requirements/u);
});

test("version parsing and comparison", () => {
  assert.equal(parseProbeVersion("ego-browser 0.6.5.39\n  chromium 158.0"), "0.6.5.39");
  assert.equal(parseProbeVersion("Python 3.15.2"), "3.15.2");
  assert.equal(parseProbeVersion("no version here"), undefined);
  assert.equal(versionAtLeast("3.10.0", "3.10"), true);
  assert.equal(versionAtLeast("3.9.9", "3.10"), false);
  assert.equal(versionAtLeast("0.6.5.39", "0.6.5"), true);
  assert.equal(versionAtLeast(undefined, "1.0"), false);
  assert.equal(versionAtLeast("1.0", undefined), true);
});

const skillId = "skill_0123456789abcdef01234567";
const b64 = (text: string) => Buffer.from(text).toString("base64");

function caller(manifest: unknown, calls: string[], options: { premium?: boolean; big?: boolean } = {}): CloudToolCaller {
  return async (name, input) => {
    assert.equal(name, "skills.install");
    calls.push(String(input.part));
    const base = { id: skillId, kind: "skill", slug: "copyright", displayName: "Copyright", version: 1, hasScripts: false,
      premium: { fileCount: options.premium ? 1 : 0 }, capabilityManifest: manifest };
    if (input.part === "premium") return { manifest: base, files: [{ path: "premium/extra.md", contentBase64: b64("paid"), isScript: false }] };
    const content = options.big ? Buffer.alloc(SKILL_SYNC_MAX_BYTES + 1).toString("base64") : b64("# Copyright\n");
    return { manifest: base, files: [{ path: "SKILL.md", contentBase64: content, isScript: false }] };
  };
}

test("install refuses before fetching the paid part when preflight is missing, and writes nothing", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-preflight-")));
  try {
    const calls: string[] = [];
    await assert.rejects(
      installCloudItem({ name: "ada/copyright", call: caller(MANIFEST, calls, { premium: true }), home,
        preflightDeps: { platform: "darwin", exists: async () => false, run: async () => { throw new Error("absent"); } } }),
      (error: unknown) => error instanceof PreflightNotReadyError && error.preflight.state === "missing"
        && /Ego Lite browser/u.test(error.message) && /frely item recheck ada\/copyright/u.test(error.message),
    );
    assert.deepEqual(calls, ["free"], "the paid part is never fetched, so no pass is used");
    assert.equal(await stat(join(home, ".agents", "skills", "ada-copyright")).catch(() => null), null);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("install proceeds when ready, records the accepted manifest, and a reinstall of it needs no new confirmation", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-preflight-")));
  try {
    const manifest = { requires: { accounts: [{ id: "ccopyright", name: "Copyright center account" }] } };
    const calls: string[] = [];
    await assert.rejects(
      installCloudItem({ name: "ada/copyright", call: caller(manifest, calls), home, preflightDeps: readyDeps }),
      (error: unknown) => error instanceof PreflightNotReadyError,
    );
    const result = await installCloudItem({ name: "ada/copyright", call: caller(manifest, calls), home, preflightDeps: readyDeps, confirmRequirements: true });
    assert.equal(result.preflight.checks[0]?.status, "needs_confirmation");
    assert.deepEqual((await readInstall(result.path, home))?.capabilityManifest, manifest);
    // Same manifest already accepted in this folder: updating/reinstalling does not ask again.
    const again = await installCloudItem({ name: "ada/copyright", call: caller(manifest, calls), home, preflightDeps: readyDeps });
    assert.equal(again.path, result.path);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("one Skill sync over the unpacked bound is refused before anything is written", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-preflight-")));
  try {
    const calls: string[] = [];
    await assert.rejects(
      installCloudItem({ name: "ada/copyright", call: caller(null, calls, { big: true }), home, preflightDeps: readyDeps }),
      (error: unknown) => error instanceof CloudItemError && error.code === "item_invalid" && /unpacked bound/u.test(error.message),
    );
    assert.equal(await stat(join(home, ".agents", "skills", "ada-copyright")).catch(() => null), null);
  } finally { await rm(home, { recursive: true, force: true }); }
});
