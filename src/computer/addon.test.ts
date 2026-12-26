import assert from "node:assert/strict";
import test from "node:test";
import { addonSummary, checkComputerAddon, computerAddonState, walkComputerPermissions } from "./addon.js";

test("link computer on only discovers the external OCU; it installs nothing", async () => {
  const present = await checkComputerAddon({ ocuBinary: async () => "/Applications/Open Computer Use.app/Contents/MacOS/OpenComputerUse" });
  assert.deepEqual(present, { ocu: "present" });
  const missing = await checkComputerAddon({ ocuBinary: async () => null });
  assert.equal(missing.ocu, "missing");
  assert.match(missing.guidance ?? "", /npm i -g open-computer-use/u);
  assert.match(missing.guidance ?? "", /brew tap ifuryst\/open-computer-use/u);
  assert.match(missing.guidance ?? "", /never downloads or installs/u);
});

test("addon state and summary name only the external computer-use driver", async () => {
  const state = await computerAddonState({ ocuBinary: async () => "/external/ocu" });
  assert.equal(state.ocuInstalled, true);
  assert.ok(!("helperInstalled" in state));
  assert.match(addonSummary(state), /^Open Computer Use \(external\): installed \(/u);
  assert.doesNotMatch(addonSummary(state), /Helper|desktop|managed/iu);
  assert.equal(addonSummary({ ocuInstalled: false, ocuVersion: "unknown" }), "Open Computer Use (external): not installed");
});

test("the permission walk checks the external copy, or guides installation when absent", async () => {
  const walk = await walkComputerPermissions({
    platform: "darwin",
    ocuBinary: async () => "/external/OpenComputerUse",
    ocuDoctor: async (binary) => `grant both (${binary})`,
  });
  assert.equal(walk.text, "Computer-use permission check:\ngrant both (/external/OpenComputerUse)");
  const missing = await walkComputerPermissions({ platform: "darwin", ocuBinary: async () => null });
  assert.match(missing.text, /not installed/u);
  assert.match(missing.text, /npm i -g open-computer-use/u);
  assert.equal((await walkComputerPermissions({ platform: "linux", ocuBinary: async () => null })).text, "");
});
