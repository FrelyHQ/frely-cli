import assert from "node:assert/strict";
import test from "node:test";
import { addonSummary, addonWarning, installDesktopAddon, walkDesktopPermissions, type AddonDeps } from "./addon.js";
import type { DesktopReady } from "../device/desktop-helper.js";

const ready = (screenCapture: boolean, accessibility: boolean): DesktopReady => ({ screenCapture, accessibility, displays: [] });

function recorder(overrides: Partial<AddonDeps> = {}) {
  const calls: string[] = [];
  const deps: AddonDeps = {
    platform: "darwin",
    ocuPresent: async () => false,
    installOcu: async () => { calls.push("installOcu"); },
    helperPresent: async () => true,
    installHelper: async () => { calls.push("installHelper"); return { path: "/h", installed: true }; },
    ...overrides,
  };
  return { calls, deps };
}

test("nothing installed: both runtimes are installed on macOS", async () => {
  const { calls, deps } = recorder();
  const result = await installDesktopAddon(deps);
  assert.deepEqual(calls, ["installOcu", "installHelper"]);
  assert.deepEqual([result.ocu, result.helper], ["installed", "installed"]);
});

test("a present runtime is not installed again", async () => {
  const { calls, deps } = recorder({ ocuPresent: async () => true, installHelper: async () => ({ path: "/h", installed: false }) });
  const result = await installDesktopAddon(deps);
  assert.deepEqual(calls, []);
  assert.deepEqual([result.ocu, result.helper], ["present", "present"]);
});

test("one download failing does not stop the other, and the result names which failed", async () => {
  const { calls, deps } = recorder({ installOcu: async () => { throw new Error("integrity mismatch\nmore"); } });
  const result = await installDesktopAddon(deps);
  assert.deepEqual(calls, ["installHelper"]);
  assert.equal(result.ocu, "failed");
  assert.equal(result.helper, "installed");
  assert.equal(result.errors.ocu, "integrity mismatch");
  assert.throws(() => addonWarning(result, "ocu"), /computer-use runtime: integrity mismatch/u);
  assert.match(addonWarning(result, "helper"), /computer-use runtime could not be installed/u);
});

test("outside macOS only the computer-use runtime is installed and the helper is unsupported", async () => {
  const { calls, deps } = recorder({ platform: "linux" });
  const result = await installDesktopAddon(deps);
  assert.deepEqual(calls, ["installOcu"]);
  assert.equal(result.helper, "unsupported");
  assert.match(addonSummary({ ocuInstalled: true, ocuVersion: "1", helperInstalled: false, helperVersion: "1", helperSupported: false }), /Desktop Helper not available/u);
});

test("permissions are walked in order: the helper's prompts finish before the computer-use check runs", async () => {
  const events: string[] = [];
  let reads = 0;
  const walk = await walkDesktopPermissions({
    platform: "darwin", helperPresent: async () => true, sleep: async () => {}, waitMs: 60_000,
    readHelperPermissions: async () => { events.push("read"); reads += 1; return reads < 3 ? ready(true, false) : ready(true, true); },
    requestHelperPermissions: () => { events.push("request"); },
    ocuDoctor: async () => { events.push("doctor"); return "ok"; },
  });
  assert.deepEqual(events, ["read", "request", "read", "read", "doctor"]);
  assert.equal(walk.helperReady, true);
  assert.match(walk.text, /2 of 2/u);
  assert.match(walk.text, /Computer-use permission check:\nok/u);
});

test("if the helper's permissions are not on in time, the computer-use check is left for doctor", async () => {
  const events: string[] = [];
  const walk = await walkDesktopPermissions({
    platform: "darwin", helperPresent: async () => true, sleep: async () => {}, waitMs: 0,
    readHelperPermissions: async () => ready(false, false),
    requestHelperPermissions: () => { events.push("request"); },
    ocuDoctor: async () => { events.push("doctor"); return "x"; },
  });
  assert.deepEqual(events, ["request"]);
  assert.equal(walk.helperReady, false);
  assert.match(walk.text, /0 of 2/u);
});

test("Windows walks only the computer-use check, Linux nothing", async () => {
  let doctors = 0;
  const base = { helperPresent: async () => false, ocuDoctor: async () => { doctors += 1; return "w"; } };
  assert.match((await walkDesktopPermissions({ ...base, platform: "win32" })).text, /Computer-use permission check/u);
  assert.equal((await walkDesktopPermissions({ ...base, platform: "linux" })).text, "");
  assert.equal(doctors, 1);
});
