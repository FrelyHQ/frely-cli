import test from "node:test";
import assert from "node:assert/strict";
import {
  applyLeaseProbe, formatLockedUse, LEASE_FAILURE_TTL_SECONDS, leaseFailureIsCurrent, lockedUseBlocker,
  lockedUseLeaseReady, lockedUseUnavailableMessage,
  parseLockedUseSessionLog, parseLockedUseStatus, parseScreenLockedSince, prepareLockedUseLease, runLockedUseCommand,
} from "./locked-use.js";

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

const failedLog = [
  { event: "preparing", seconds: 300 },
  { event: "guardianState", phase: "shielding", session: "locked" },
  { event: "stopping", reason: "stopRequested" },
  { event: "lockConfirmed", shieldReleased: true },
].map((row) => JSON.stringify(row)).join("\n");
const guardianFailedLog = [
  { event: "preparing", seconds: 300 },
  { event: "guardianState", phase: "shielding", session: "locked" },
  { event: "guardianState", phase: "shielding", session: "unlocked" },
  { event: "guardHealthFailure", coverageFailure: "activeDisplayCountUnavailable", coverageHealthy: false },
  { event: "stopping", reason: "guardianFailure" },
  { event: "guardianState", phase: "relocking", session: "locked", reason: "guardianFailure" },
  { event: "lockConfirmed", shieldReleased: true },
].map((row) => JSON.stringify(row)).join("\n");
const unlockedLog = [
  { event: "preparing", seconds: 300 },
  { event: "guardianState", phase: "shielding", session: "locked" },
  { event: "guardianState", phase: "shielding", session: "unlocked" },
  { event: "stopping", reason: "idleTimeout" },
].map((row) => JSON.stringify(row)).join("\n");

test("lease probe distinguishes never-unlocked from unlocked attempts", () => {
  const ended = Date.parse("2026-12-24T15:56:53.000Z");
  const failed = parseLockedUseSessionLog(failedLog, ended, ended + 60_000);
  assert.equal(failed.outcome, "never-unlocked");
  assert.equal(failed.stopReason, "stopRequested");
  assert.equal(failed.ageSeconds, 60);
  assert.equal(parseLockedUseSessionLog(unlockedLog, ended, ended).outcome, "unlocked");
  assert.equal(parseLockedUseSessionLog("{}", ended, ended).outcome, "incomplete");
});

test("a current-episode lease failure overrides the static available=true", () => {
  const status = parseLockedUseStatus(JSON.stringify({
    stage: "enabled", enabled: true, available: true,
    session: { state: "locked", userID: 501 }, clientApproved: true,
    brokerInstalled: true, pluginInstalled: true, blockers: [],
  }))!;
  const lockedSince = Date.parse("2026-12-24T15:56:41.000Z");
  const probe = parseLockedUseSessionLog(failedLog, lockedSince + 12_000, lockedSince + 900_000);
  const enriched = applyLeaseProbe(status, probe, lockedSince);
  assert.equal(enriched.available, false);
  assert.equal(enriched.leaseProbe?.outcome, "never-unlocked");
  assert.match(lockedUseBlocker(enriched)!, /waits for a manual unlock/);
  assert.match(formatLockedUse(enriched), /Lease probe: last attempt ended .*outcome=never-unlocked/);
  assert.match(lockedUseUnavailableMessage(probe), /awaitingManualUnlock/);
  // A failure from a previous lock episode does not poison a fresh lock.
  assert.equal(leaseFailureIsCurrent(probe, lockedSince + 3_600_000), false);
  assert.equal(applyLeaseProbe(status, probe, lockedSince + 3_600_000).available, true);
  // Unlocked session: probe is reported but availability stands.
  const unlockedStatus = { ...status, sessionState: "unlocked" };
  assert.equal(applyLeaseProbe(unlockedStatus, probe, lockedSince).available, true);
});

test("screen-lock timestamp parses only while locked", () => {
  const raw = '"IOConsoleUsers" = ({"CGSSessionScreenLockedTime"=1798127801,"CGSSessionScreenIsLocked"=Yes})';
  assert.equal(parseScreenLockedSince(raw), 1798127801000);
  assert.equal(parseScreenLockedSince(raw.replace("=Yes", "=No")), null);
  assert.equal(parseScreenLockedSince(""), null);
});

test("prepare sleeps the display only on the first attempt of a lock episode", async () => {
  const lockedSince = Date.parse("2026-12-24T15:56:41.000Z");
  let sleeps = 0;
  const deps = (probe: ReturnType<typeof parseLockedUseSessionLog> | null, since: number | null = lockedSince) => ({
    lockedSince: async () => since,
    probe: async () => probe,
    sleepDisplay: async () => { sleeps += 1; },
    wait: async () => undefined,
  });
  assert.equal(await prepareLockedUseLease(deps(null)), true);
  assert.equal(sleeps, 1);
  // Broker already parked this episode: sleeping again cannot help.
  const failed = parseLockedUseSessionLog(failedLog, lockedSince + 12_000, lockedSince + 60_000);
  assert.equal(await prepareLockedUseLease(deps(failed)), false);
  // Unlocked: never touch the display.
  assert.equal(await prepareLockedUseLease(deps(null, null)), false);
  assert.equal(sleeps, 1);
});

test("guardian display-coverage failure is a current failure, not a healthy unlock", async () => {
  const status = parseLockedUseStatus(JSON.stringify({
    stage: "enabled", enabled: true, available: true,
    session: { state: "locked", userID: 501 }, clientApproved: true,
    brokerInstalled: true, pluginInstalled: true, blockers: [],
  }))!;
  const lockedSince = Date.parse("2026-12-27T18:17:14.000Z");
  const probe = parseLockedUseSessionLog(guardianFailedLog, lockedSince + 1_970_000, lockedSince + 2_000_000);
  assert.equal(probe.outcome, "guardian-failed");
  assert.equal(probe.coverageFailure, "activeDisplayCountUnavailable");
  assert.equal(leaseFailureIsCurrent(probe, lockedSince), true);
  const enriched = applyLeaseProbe(status, probe, lockedSince);
  assert.equal(enriched.available, false);
  assert.match(lockedUseBlocker(enriched)!, /lid was closed/);
  assert.match(lockedUseUnavailableMessage(probe), /clamshell\/display-off/);
  assert.match(formatLockedUse(enriched), /coverageFailure=activeDisplayCountUnavailable/);
  // Self-recovery: after the display returns, prepare may run again this lock episode.
  let sleeps = 0;
  assert.equal(await prepareLockedUseLease({
    lockedSince: async () => lockedSince,
    probe: async () => probe,
    sleepDisplay: async () => { sleeps += 1; },
    wait: async () => undefined,
  }), true);
  assert.equal(sleeps, 1);
});

test("a lease failure older than the TTL no longer blocks prepare or availability (td_1b7839d1)", async () => {
  const status = parseLockedUseStatus(JSON.stringify({
    stage: "enabled", enabled: true, available: true,
    session: { state: "locked", userID: 501 }, clientApproved: true,
    brokerInstalled: true, pluginInstalled: true, blockers: [],
  }))!;
  const lockedSince = Date.parse("2026-12-29T10:00:00.000Z");
  const ended = lockedSince + 60_000;
  // At the TTL boundary the failure is still current; past it, it is stale history.
  const atTtl = parseLockedUseSessionLog(failedLog, ended, ended + LEASE_FAILURE_TTL_SECONDS * 1000);
  assert.equal(leaseFailureIsCurrent(atTtl, lockedSince), true);
  const stale = parseLockedUseSessionLog(failedLog, ended, ended + (LEASE_FAILURE_TTL_SECONDS + 1) * 1000);
  assert.equal(leaseFailureIsCurrent(stale, lockedSince), false);
  assert.equal(applyLeaseProbe(status, stale, lockedSince).available, true);
  // Prepare (display-wake) runs again for the stale failure, same lock episode.
  let sleeps = 0;
  assert.equal(await prepareLockedUseLease({
    lockedSince: async () => lockedSince,
    probe: async () => stale,
    sleepDisplay: async () => { sleeps += 1; },
    wait: async () => undefined,
  }), true);
  assert.equal(sleeps, 1);
});

test("lease-ready: probe failure alone still dispatches; component gaps do not", () => {
  const status = parseLockedUseStatus(JSON.stringify({
    stage: "enabled", enabled: true, available: true,
    session: { state: "locked", userID: 501 }, clientApproved: true,
    brokerInstalled: true, pluginInstalled: true, blockers: [],
  }))!;
  const lockedSince = Date.parse("2026-12-29T10:00:00.000Z");
  const probe = parseLockedUseSessionLog(failedLog, lockedSince + 60_000, lockedSince + 120_000);
  const enriched = applyLeaseProbe(status, probe, lockedSince);
  assert.equal(enriched.available, false);
  // The old failure must not pre-block dispatch: the call itself starts the fresh lease.
  assert.equal(lockedUseLeaseReady(enriched), true);
  assert.equal(lockedUseLeaseReady(status), true);
  // Genuine component gaps stay not-ready.
  assert.equal(lockedUseLeaseReady({ ...enriched, clientApproved: false }), false);
  assert.equal(lockedUseLeaseReady({ ...enriched, brokerInstalled: false }), false);
  assert.equal(lockedUseLeaseReady({ ...enriched, pluginInstalled: false }), false);
  assert.equal(lockedUseLeaseReady({ ...enriched, enabled: false }), false);
  // available=false for a non-probe reason stays not-ready.
  assert.equal(lockedUseLeaseReady({ ...enriched, blockers: [...enriched.blockers, "upstream says no"] }), false);
  assert.equal(lockedUseLeaseReady({ ...status, available: false }), false);
});

test("unavailable message distinguishes a fresh retry failure from no new lease", () => {
  const probe = parseLockedUseSessionLog(failedLog, Date.parse("2026-12-29T10:01:00.000Z"), Date.parse("2026-12-29T10:02:00.000Z"));
  const fresh = lockedUseUnavailableMessage(probe, true, "fresh-failure");
  assert.match(fresh, /fresh lease attempt ended at 2026-12-29T10:01:00/);
  assert.match(fresh, /current failure, not a stale cached one/);
  assert.match(fresh, /open the lid or connect a display/);
  assert.match(fresh, /Unlock the Mac once by hand|unlock the Mac once by hand/);
  const parked = lockedUseUnavailableMessage(probe, true, "no-new-lease");
  assert.match(parked, /no new lease attempt was logged/);
  assert.match(parked, /awaitingManualUnlock/);
  assert.match(parked, /open the lid or connect a display/);
  assert.match(parked, /Unlock the Mac once by hand/);
});
