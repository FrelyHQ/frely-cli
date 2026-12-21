import test from "node:test";
import assert from "node:assert/strict";
import { formatLockedUse, lockedUseBlocker, parseLockedUseStatus, runLockedUseCommand } from "./locked-use.js";

const raw = JSON.stringify({
  stage: "not-installed", enabled: false, available: false,
  session: { state: "locked", userID: 501 }, clientApproved: false,
  brokerInstalled: false, pluginInstalled: false, blockers: ["Run ocu locked-use enable"],
});

test("parses upstream locked-use status and names the locked-screen blocker", () => {
  const status = parseLockedUseStatus(raw)!;
  assert.equal(status.stage, "not-installed");
  assert.equal(status.sessionState, "locked");
  assert.match(lockedUseBlocker(status)!, /screen is locked and Locked Use is not available/);
  assert.match(formatLockedUse(status), /Locked Use: not enabled \(stage=not-installed, session=locked\)/);
  assert.equal(parseLockedUseStatus("nope"), null);
  assert.equal(lockedUseBlocker({ ...status, available: true }), null);
});

test("enable refuses headless and runs interactively only in a terminal", async () => {
  const status = parseLockedUseStatus(raw);
  const base = { binary: async () => "/managed/OpenComputerUse", status: async () => status, platform: "darwin" as const };
  await assert.rejects(
    runLockedUseCommand(["enable"], { ...base, isTerminal: false, runInteractive: async () => 0 }),
    /desktop terminal/);
  const ran: string[] = [];
  const out = await runLockedUseCommand(["enable"], {
    ...base, isTerminal: true,
    runInteractive: async (_binary, action) => { ran.push(action); return 0; },
  });
  assert.deepEqual(ran, ["enable"]);
  assert.match(out, /Locked Use enable finished/);
});

test("status --json reports lockedUse and blocker; non-mac explains", async () => {
  const status = parseLockedUseStatus(raw);
  const deps = { binary: async () => "/managed/OpenComputerUse", status: async () => status,
    runInteractive: async () => 0, isTerminal: false, platform: "darwin" as const };
  const payload = JSON.parse(await runLockedUseCommand(["status", "--json"], deps));
  assert.equal(payload.lockedUse.stage, "not-installed");
  assert.match(payload.blocker, /screen is locked/);
  assert.match(await runLockedUseCommand(["status"], { ...deps, platform: "linux" as const }), /macOS feature/);
});
