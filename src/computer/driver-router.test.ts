import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateDriver,
  rerouteAfterScreenLocked,
  routeDriver,
  versionAtLeast,
  type DriverStatus,
} from "./driver-router.js";
import { CuaBackend, discoverCua, parseCuaPermissions, parseCuaVersion } from "./cua.js";
import { parseOcuDoctorPermissions } from "./ocu.js";
import { lockedUseReadiness, type LockedUseStatus } from "./locked-use.js";
import { RoutingBackend } from "./routing-backend.js";
import type { OcuBackend, OcuResult } from "./ocu.js";

const cuaOk: DriverStatus = {
  driver: "cua", installed: true, version: "0.86.0", enabled: true,
  daemonRunning: true, permissions: { accessibility: true, screenRecording: true },
};
const ocuOk: DriverStatus = {
  driver: "ocu", installed: true, version: "1.1.7", enabled: true,
  daemonRunning: true, permissions: { accessibility: true, screenRecording: true },
};
const absent = (driver: "cua" | "ocu"): DriverStatus => ({
  driver, installed: false, enabled: false, permissions: {},
});

test("version floor comparison", () => {
  assert.equal(versionAtLeast("0.86.0", "0.80.0"), true);
  assert.equal(versionAtLeast("0.80.0", "0.80.0"), true);
  assert.equal(versionAtLeast("0.20.0", "0.80.0"), false);
  assert.equal(versionAtLeast(undefined, "0.80.0"), false);
  assert.equal(versionAtLeast("1.1.7", "1.1.0"), true);
});

test("unlocked prefers Cua, locked uses OCU", () => {
  assert.equal(routeDriver({ lockState: "unlocked", cua: cuaOk, ocu: ocuOk }).driver, "cua");
  assert.equal(routeDriver({ lockState: "locked", cua: cuaOk, ocu: ocuOk }).driver, "ocu");
  assert.equal(routeDriver({ lockState: "unknown", cua: cuaOk, ocu: ocuOk }).driver, "cua");
});

test("single driver degrades; locked with only Cua reports screen_locked", () => {
  assert.equal(routeDriver({ lockState: "unlocked", cua: absent("cua"), ocu: ocuOk }).driver, "ocu");
  assert.equal(routeDriver({ lockState: "locked", cua: absent("cua"), ocu: ocuOk }).driver, "ocu");
  const locked = routeDriver({ lockState: "locked", cua: cuaOk, ocu: absent("ocu") });
  assert.equal(locked.ok, false);
  assert.equal(locked.error?.code, "screen_locked");
  assert.match(locked.error!.guidance, /Unlock/);
});

test("neither installed reports install guidance", () => {
  for (const lockState of ["unlocked", "locked", "unknown"] as const) {
    const decision = routeDriver({ lockState, cua: absent("cua"), ocu: absent("ocu") });
    assert.equal(decision.error?.code, "no_driver_installed", lockState);
    assert.match(decision.error!.guidance, /official channel/);
  }
});

test("below-floor, unenabled, daemon-down and permission-missing are concrete errors", () => {
  const old = routeDriver({ lockState: "unlocked", cua: { ...cuaOk, version: "0.20.0" }, ocu: absent("ocu") });
  assert.equal(old.error?.code, "driver_below_min_version");
  const unenabled = routeDriver({ lockState: "unlocked", cua: { ...cuaOk, enabled: false }, ocu: absent("ocu") });
  assert.equal(unenabled.error?.code, "driver_not_enabled");
  assert.match(unenabled.error!.guidance, /device\.local_mcp enable/);
  const daemon = routeDriver({ lockState: "unlocked", cua: { ...cuaOk, daemonRunning: false }, ocu: absent("ocu") });
  assert.equal(daemon.error?.code, "daemon_not_running");
  const permission = routeDriver({
    lockState: "unlocked",
    cua: { ...cuaOk, permissions: { accessibility: false, screenRecording: true } },
    ocu: absent("ocu"),
  });
  assert.equal(permission.error?.code, "permission_missing");
});

test("locked with broken OCU reports OCU root cause, not generic locked", () => {
  const decision = routeDriver({
    lockState: "locked", cua: cuaOk,
    ocu: { ...ocuOk, permissions: { accessibility: true, screenRecording: false } },
  });
  assert.equal(decision.error?.code, "permission_missing");
  assert.equal(decision.error?.driver, "ocu");
  assert.match(decision.error!.guidance, /unlock/i);
});

test("stickiness: bound driver stays, lock transitions switch and invalidate references", () => {
  const sticky = routeDriver({ lockState: "unlocked", cua: cuaOk, ocu: ocuOk, boundDriver: "ocu" });
  assert.equal(sticky.driver, "ocu");
  assert.equal(sticky.switched, false);
  const lockedSwitch = routeDriver({ lockState: "locked", cua: cuaOk, ocu: ocuOk, boundDriver: "cua" });
  assert.equal(lockedSwitch.driver, "ocu");
  assert.equal(lockedSwitch.requiresResnapshot, true);
  assert.equal(lockedSwitch.invalidatesReferences, true);
  const unlockSwitch = routeDriver({
    lockState: "unlocked", previousLockState: "locked", cua: cuaOk, ocu: ocuOk, boundDriver: "ocu",
  });
  assert.equal(unlockSwitch.driver, "cua");
  assert.equal(unlockSwitch.invalidatesReferences, true);
  const unknownSticky = routeDriver({ lockState: "unknown", cua: cuaOk, ocu: ocuOk, boundDriver: "ocu" });
  assert.equal(unknownSticky.driver, "ocu");
});

test("bound driver becoming unusable falls back with reference invalidation", () => {
  const decision = routeDriver({
    lockState: "unlocked", cua: { ...cuaOk, daemonRunning: false }, ocu: ocuOk, boundDriver: "cua",
  });
  assert.equal(decision.driver, "ocu");
  assert.equal(decision.switched, true);
  assert.equal(decision.invalidatesReferences, true);
});

test("reroute after Cua screen_locked switches to OCU", () => {
  const decision = rerouteAfterScreenLocked({ cua: cuaOk, ocu: ocuOk });
  assert.equal(decision.driver, "ocu");
  assert.equal(decision.requiresResnapshot, true);
  const noOcu = rerouteAfterScreenLocked({ cua: cuaOk, ocu: absent("ocu") });
  assert.equal(noOcu.error?.code, "screen_locked");
});

test("unknown daemon/permission state warns instead of blocking; Cua AX-only warns", () => {
  const assessment = evaluateDriver({
    driver: "cua", installed: true, version: "0.86.0", enabled: true,
    permissions: { accessibility: true, screenRecording: false },
  });
  assert.equal(assessment.usable, true);
  assert.ok(assessment.warnings.some((w) => /AX-tree only/.test(w)));
  const screenshot = evaluateDriver(
    { driver: "cua", installed: true, version: "0.86.0", enabled: true, permissions: { accessibility: true, screenRecording: false } },
    { requiresScreenshot: true },
  );
  assert.equal(screenshot.usable, false);
});

test("Cua discovery parsing", () => {
  assert.equal(parseCuaVersion("cua-driver 0.86.0"), "0.86.0");
  assert.deepEqual(
    parseCuaPermissions('{"accessibility":true,"screen_recording":false,"daemon_running":true}'),
    { accessibility: true, screenRecording: false, daemonRunning: true },
  );
  assert.deepEqual(parseCuaPermissions("no json"), {});
});

test("discoverCua reports absent when no candidate exists", async () => {
  const status = await discoverCua({ home: "/nonexistent-home", pathEnv: "", platform: "linux" });
  assert.equal(status.installed, false);
});

function fakeBackend(handler: (name: string) => OcuResult): OcuBackend & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async listTools() { return [{ name: "list_apps", inputSchema: {} }]; },
    async callTool(name: string) { calls.push(name); return handler(name); },
    async close() {},
  };
}

test("RoutingBackend dispatches by lock state and sticks per task", async () => {
  const cua = fakeBackend(() => ({ content: [{ type: "text", text: "cua" }] }));
  const ocu = fakeBackend(() => ({ content: [{ type: "text", text: "ocu" }] }));
  let lock: "locked" | "unlocked" = "unlocked";
  const router = new RoutingBackend({
    cua, ocu,
    discover: async () => ({ cua: cuaOk, ocu: ocuOk }),
    lockState: async () => lock,
  });
  assert.equal((await router.callTool("list_apps", {})).content[0]?.text, "cua");
  lock = "locked";
  const switched = await router.callTool("list_apps", {});
  assert.match(switched.content[0]?.text ?? "", /driver switched to ocu/);
  assert.equal(switched.content[1]?.text, "ocu");
  lock = "unlocked";
  const back = await router.callTool("list_apps", {});
  assert.match(back.content[0]?.text ?? "", /driver switched to cua/);
});

test("RoutingBackend re-routes once when Cua refuses screen_locked", async () => {
  const cua = fakeBackend(() => { throw new Error("cua-driver click failed (screen_locked): wake and unlock"); });
  const ocu = fakeBackend(() => ({ content: [{ type: "text", text: "ocu" }] }));
  const router = new RoutingBackend({
    cua, ocu,
    discover: async () => ({ cua: cuaOk, ocu: ocuOk }),
    lockState: async () => "unknown",
  });
  const result = await router.callTool("click", { app: "Calculator" });
  assert.match(result.content[0]?.text ?? "", /driver switched to ocu/);
  assert.equal(ocu.calls.length, 1);
});

test("CuaBackend maps unified tools to cua-driver calls with session tokens", async () => {
  const seen: { name: string; args: Record<string, unknown> }[] = [];
  const run = async (_command: string, argv: string[]): Promise<string> => {
    const name = argv[1]!;
    const args = JSON.parse(argv[2]!) as Record<string, unknown>;
    seen.push({ name, args });
    if (name === "list_windows") {
      return JSON.stringify({ windows: [{ window_id: 20057, pid: 38884, app_name: "Calculator", is_on_screen: true }] });
    }
    if (name === "get_window_state") {
      return JSON.stringify({ snapshot_id: "s00000056", tree_markdown: "- [6] AXButton (7)", screenshot_png_b64: "aGk=" });
    }
    return JSON.stringify({ ok: true });
  };
  const backend = new CuaBackend("/fake/cua-driver", { run, session: "test-session" });
  const state = await backend.callTool("get_app_state", { app: "Calculator" });
  assert.equal(state.content[0]?.text, "- [6] AXButton (7)");
  assert.equal(state.content[1]?.type, "image");
  await backend.callTool("click", { app: "Calculator", element_index: "6" });
  const click = seen.find((entry) => entry.name === "click")!;
  assert.equal(click.args.element_token, "s00000056:6");
  assert.equal(click.args.session, "test-session");
  await backend.callTool("press_key", { app: "Calculator", key: "cmd+s" });
  const press = seen.find((entry) => entry.name === "press_key")!;
  assert.equal(press.args.key, "s");
  assert.deepEqual(press.args.modifiers, ["command"]);
});

test("locked with known-not-ready Locked Use fails fast, unknown dispatches", () => {
  const notReady = routeDriver({
    lockState: "locked", cua: cuaOk,
    ocu: { ...ocuOk, lockedUse: { ready: false, detail: "broker waits for a manual unlock" } },
  });
  assert.equal(notReady.ok, false);
  assert.equal(notReady.error?.code, "locked_use_not_ready");
  assert.match(notReady.error!.message, /manual unlock/);
  assert.match(notReady.error!.guidance, /Unlock the Mac once by hand/);
  const unknown = routeDriver({ lockState: "locked", cua: cuaOk, ocu: ocuOk });
  assert.equal(unknown.driver, "ocu");
  assert.match(unknown.warnings.join(" "), /readiness unknown/);
  const ready = routeDriver({
    lockState: "locked", cua: cuaOk, ocu: { ...ocuOk, lockedUse: { ready: true } },
  });
  assert.equal(ready.driver, "ocu");
  assert.doesNotMatch(ready.warnings.join(" "), /readiness/);
});

test("unlocked warns before locking when Locked Use is not ready", () => {
  const decision = routeDriver({
    lockState: "unlocked", cua: cuaOk,
    ocu: { ...ocuOk, lockedUse: { ready: false, detail: "client not approved" } },
  });
  assert.equal(decision.driver, "cua");
  assert.match(decision.warnings.join(" "), /Locked Use is not ready.*client not approved/);
  // OCU stays usable unlocked without a lease (single-driver degradation).
  const ocuOnly = routeDriver({
    lockState: "unlocked", cua: absent("cua"),
    ocu: { ...ocuOk, lockedUse: { ready: false } },
  });
  assert.equal(ocuOnly.driver, "ocu");
});

test("OCU doctor probe parses into routing permissions", () => {
  assert.deepEqual(
    parseOcuDoctorPermissions('{"accessibilityTrusted":true,"allGranted":false,"screenCaptureGranted":false}'),
    { accessibility: true, screenRecording: false },
  );
  assert.deepEqual(parseOcuDoctorPermissions("not json"), {});
  assert.deepEqual(parseOcuDoctorPermissions('{"platform":"macos"}'), {});
});

test("lockedUseReadiness: ready only on full positive evidence", () => {
  const base: LockedUseStatus = {
    stage: "enabled", enabled: true, available: true, sessionState: "unlocked",
    clientApproved: true, brokerInstalled: true, pluginInstalled: true, blockers: [],
  };
  assert.deepEqual(lockedUseReadiness(null), {});
  assert.deepEqual(lockedUseReadiness(base), { ready: true });
  const parked = lockedUseReadiness({ ...base, available: false, blockers: ["lease never unlocked"] });
  assert.equal(parked.ready, false);
  assert.match(parked.detail!, /lease never unlocked/);
  assert.equal(lockedUseReadiness({ ...base, enabled: false, available: false }).ready, false);
  assert.match(lockedUseReadiness({ ...base, clientApproved: false }).detail!, /client not approved/);
});

test("CuaBackend list_apps is one app per line (blocked-line redaction safe)", async () => {
  const run = async (): Promise<string> => JSON.stringify({
    apps: [
      { name: "Calculator", bundle_id: "com.apple.calculator", pid: 38884, running: true },
      { name: "Terminal", bundle_id: "com.apple.Terminal", pid: 999, running: true },
      { name: "Finder", bundle_id: "com.apple.finder", pid: 677, running: true },
    ],
  });
  const backend = new CuaBackend("/fake/cua-driver", { run, session: "test-session" });
  const result = await backend.callTool("list_apps", {});
  const lines = (result.content[0]?.text ?? "").split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /Calculator \(com\.apple\.calculator\) pid=38884 running/);
});
