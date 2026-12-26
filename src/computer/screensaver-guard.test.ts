import assert from "node:assert/strict";
import test from "node:test";
import {
  BLACK_SCREENSAVER_POLICY,
  ScreensaverGuard,
  caffeinateArgs,
  guardTransition,
  parseScreensaverDefaults,
  screensaverDefaultsCommands,
  screensaverPolicySatisfied,
} from "./screensaver-guard.js";

test("caffeinate blocks idle system sleep only, never the display", () => {
  assert.deepEqual(caffeinateArgs(4242), ["-i", "-w", "4242"]);
  assert.ok(!caffeinateArgs(4242).includes("-d"));
});

test("black screensaver policy: 5 min idle, wake locks immediately", () => {
  assert.equal(BLACK_SCREENSAVER_POLICY.idleTimeSeconds, 300);
  assert.equal(BLACK_SCREENSAVER_POLICY.askForPassword, true);
  assert.equal(BLACK_SCREENSAVER_POLICY.askForPasswordDelaySeconds, 0);
  assert.equal(BLACK_SCREENSAVER_POLICY.moduleName, "FloatingMessage");
  const commands = screensaverDefaultsCommands().map((argv) => argv.join(" "));
  assert.ok(commands.some((c) => c.includes("idleTime -int 300")));
  assert.ok(commands.some((c) => c.includes("askForPasswordDelay -int 0")));
  assert.ok(commands.some((c) => c.includes("FloatingMessage.saver")));
});

test("parse + satisfied round-trip, and drift is detected", () => {
  const raw = `{
    askForPassword = 1;
    askForPasswordDelay = 0;
    idleTime = 300;
    moduleDict = { moduleName = FloatingMessage; path = "/System/Library/Screen Savers/FloatingMessage.saver"; type = 0; };
    tokenRemovalAction = 0;
}`;
  const parsed = parseScreensaverDefaults(raw);
  assert.deepEqual(parsed, {
    idleTimeSeconds: 300,
    askForPassword: true,
    askForPasswordDelaySeconds: 0,
    moduleName: "FloatingMessage",
  });
  assert.equal(screensaverPolicySatisfied(parsed), true);
  assert.equal(screensaverPolicySatisfied({ ...parsed, askForPasswordDelaySeconds: 3600 }), false);
  assert.equal(screensaverPolicySatisfied(parseScreensaverDefaults("{ tokenRemovalAction = 0; }")), false);
});

test("transition table: lock prepares lease, unlock re-arms, steady/unknown do nothing", () => {
  assert.equal(guardTransition(null, true), "none");
  assert.equal(guardTransition(false, null), "none");
  assert.equal(guardTransition(false, true), "prepare-locked-use-lease");
  assert.equal(guardTransition(true, false), "rearm-after-unlock");
  assert.equal(guardTransition(true, true), "none");
  assert.equal(guardTransition(false, false), "none");
});

test("guard lifecycle: arm, lease on lock, re-arm on unlock, stop kills caffeinate", async () => {
  const states: (boolean | null)[] = [false, true, true, false];
  let spawns = 0;
  let kills = 0;
  let leases = 0;
  let idleResets = 0;
  const guard = new ScreensaverGuard({
    probeLocked: async () => states.shift() ?? null,
    prepareLockedUse: async () => { leases += 1; },
    spawnCaffeinate: () => { spawns += 1; return { kill: () => { kills += 1; } } as never; },
    resetIdleTimer: () => { idleResets += 1; },
    pollMs: 60_000,
  });
  guard.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawns, 1);
  assert.equal(await guard.poll(), "prepare-locked-use-lease");
  assert.equal(leases, 1);
  assert.equal(await guard.poll(), "none");
  assert.equal(await guard.poll(), "rearm-after-unlock");
  assert.equal(spawns, 2);
  assert.equal(idleResets, 1);
  guard.stop();
  assert.ok(kills >= 2);
  assert.equal(await guard.poll(), "none");
});
