import assert from "node:assert/strict";
import test from "node:test";
import { addonSummary, addonWarning, computerAddonState, installComputerAddon, walkComputerPermissions } from "./addon.js";

test("link computer on installs only the computer-use runtime, never a desktop helper", async () => {
  let installs = 0;
  const result = await installComputerAddon({
    platform: "darwin",
    ocuPresent: async () => false,
    installOcu: async () => { installs++; },
  });
  assert.equal(installs, 1);
  assert.deepEqual(result, { ocu: "installed", errors: {} });
  assert.ok(!("helper" in result));
  assert.equal(addonWarning(result), "");
});

test("an already-present runtime is reported present on the explicit install path", async () => {
  const result = await installComputerAddon({
    platform: "darwin",
    ocuPresent: async () => true,
    installOcu: async () => undefined,
  });
  assert.deepEqual(result, { ocu: "present", errors: {} });
});

test("a failed runtime install is fatal to link computer on, with the reason", async () => {
  const result = await installComputerAddon({
    platform: "darwin",
    ocuPresent: async () => false,
    installOcu: async () => { throw new Error("download failed\nmore detail"); },
  });
  assert.equal(result.ocu, "failed");
  assert.throws(() => addonWarning(result), /Could not install the computer-use runtime: download failed/u);
});

test("addon state and summary name only the computer-use runtime", async () => {
  const state = await computerAddonState({ platform: "darwin", ocuPresent: async () => true });
  assert.equal(state.ocuInstalled, true);
  assert.ok(!("helperInstalled" in state));
  assert.match(addonSummary(state), /^Computer-use runtime: installed \(/u);
  assert.doesNotMatch(addonSummary(state), /Helper|desktop/iu);
  assert.equal(addonSummary({ ocuInstalled: false, ocuVersion: "1" }), "Computer-use runtime: not installed");
});

test("the permission walk is the computer-use check only", async () => {
  const walk = await walkComputerPermissions({ platform: "darwin", ocuDoctor: async () => "grant both" });
  assert.equal(walk.text, "Computer-use permission check:\ngrant both");
  assert.doesNotMatch(walk.text, /Helper/u);
  assert.match((await walkComputerPermissions({ platform: "win32", ocuDoctor: async () => "ok" })).text, /Computer-use permission check/u);
  assert.equal((await walkComputerPermissions({ platform: "linux", ocuDoctor: async () => "ok" })).text, "");
});
