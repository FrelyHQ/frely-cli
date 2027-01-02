import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateDriver,
  rerouteAfterScreenLocked,
  routeDriver,
  versionAtLeast,
  type DriverStatus,
} from "./driver-router.js";
import { chooseCuaWindow, CuaBackend, discoverCua, parseCuaPermissions, parseCuaVersion } from "./cua.js";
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

test("chooseCuaWindow skips auxiliary and untitled popup surfaces", () => {
  const windows = [
    { window_id: 28119, pid: 668, title: "Window", kind: "window_sharing_indicator", is_on_screen: true, z_index: 7 },
    { window_id: 27520, pid: 668, title: "", is_on_screen: true, z_index: 11 },
    { window_id: 27403, pid: 668, title: "Untitled", is_on_screen: true, z_index: 6 },
    { window_id: 27516, pid: 668, title: "t12-ocu copy", is_on_screen: true, z_index: 10 },
  ];
  assert.equal(chooseCuaWindow(windows)?.window_id, 27516);
  assert.equal(chooseCuaWindow(windows, 27520)?.window_id, 27520);
});

test("CuaBackend get_app_state recovers elements=0 via ax_host_window_id", async () => {
  const run = async (_command: string, argv: string[]): Promise<string> => {
    const name = argv[1]!;
    const args = JSON.parse(argv[2]!) as Record<string, unknown>;
    if (name === "list_windows") {
      return JSON.stringify({ windows: [
        { window_id: 27520, pid: 668, title: "", is_on_screen: true, z_index: 11 },
        { window_id: 27516, pid: 668, title: "doc", is_on_screen: true, z_index: 10 },
      ] });
    }
    if (name === "get_window_state" && args.window_id === 27520) {
      return JSON.stringify({ element_count: 0, degraded: true, ax_host_window_id: 27516,
        degraded_reason: "ax_window_unresolved", tree_markdown: "" });
    }
    if (name === "get_window_state") {
      return JSON.stringify({ element_count: 42, snapshot_id: "s1", tree_markdown: "- [1] AXTextArea" });
    }
    return JSON.stringify({ ok: true });
  };
  const backend = new CuaBackend("/fake/cua-driver", { run, session: "test-session" });
  // Explicit popup window: follows the driver's host pointer.
  const state = await backend.callTool("get_app_state", { app: "TextEdit", window_id: 27520 });
  assert.match(state.content[0]?.text ?? "", /host window 27516/);
  assert.match(state.content[0]?.text ?? "", /AXTextArea/);
  // Default selection never lands on the untitled popup in the first place.
  const fresh = new CuaBackend("/fake/cua-driver", { run, session: "test-session" });
  const picked = await fresh.callTool("get_app_state", { app: "TextEdit" });
  assert.equal(picked.content[0]?.text, "- [1] AXTextArea");
});

test("CuaBackend surfaces degraded_reason when elements=0 is unrecoverable", async () => {
  const run = async (_command: string, argv: string[]): Promise<string> => {
    const name = argv[1]!;
    if (name === "list_windows") {
      return JSON.stringify({ windows: [{ window_id: 1, pid: 2, title: "doc", is_on_screen: true }] });
    }
    return JSON.stringify({ element_count: 0, degraded: true,
      degraded_reason: "ax_window_unresolved: no host", tree_markdown: "" });
  };
  const backend = new CuaBackend("/fake/cua-driver", { run, session: "test-session" });
  const state = await backend.callTool("get_app_state", { app: "TextEdit", window_id: 1 });
  assert.match(state.content[0]?.text ?? "", /elements=0 \(degraded\): ax_window_unresolved/);
});

test("locked with lease-not-ready OCU reports locked_use_not_ready; unlocked warns pre-lock", () => {
  const notReady = { ...ocuOk, lockedUseReady: false, lockedUseDetail: "client not approved" };
  const locked = routeDriver({ lockState: "locked", cua: cuaOk, ocu: notReady });
  assert.equal(locked.ok, false);
  assert.equal(locked.error?.code, "locked_use_not_ready");
  assert.match(locked.error!.message, /client not approved/);
  assert.match(locked.error!.guidance, /pre-authorization/);
  const unlocked = routeDriver({ lockState: "unlocked", cua: cuaOk, ocu: notReady });
  assert.equal(unlocked.driver, "cua");
  assert.ok(unlocked.warnings.some((w) => /not lease-ready/.test(w)));
});

test("RoutingBackend blocks stale-reference calls after a switch until resnapshot", async () => {
  const cua = fakeBackend(() => ({ content: [{ type: "text", text: "cua" }] }));
  const ocu = fakeBackend(() => ({ content: [{ type: "text", text: "ocu" }] }));
  let lock: "locked" | "unlocked" = "unlocked";
  const router = new RoutingBackend({
    cua, ocu,
    discover: async () => ({ cua: cuaOk, ocu: ocuOk }),
    lockState: async () => lock,
  });
  await router.callTool("get_app_state", { app: "Calculator" });
  lock = "locked";
  const blocked = await router.callTool("click", { app: "Calculator", element_index: "6" });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0]?.text ?? "", /resnapshot_required/);
  assert.equal(ocu.calls.length, 0);
  const snapshot = await router.callTool("get_app_state", { app: "Calculator" });
  assert.equal(snapshot.isError, undefined);
  const click = await router.callTool("click", { app: "Calculator", element_index: "2" });
  assert.equal(click.isError, undefined);
  assert.deepEqual(ocu.calls, ["get_app_state", "click"]);
});

test("RoutingBackend.restart forwards to OCU only and binds ocu for the retry", async () => {
  let cuaRestarts = 0;
  let ocuRestarts = 0;
  const cua = { ...fakeBackend(() => ({ content: [{ type: "text", text: "cua" }] })), restart: async () => { cuaRestarts += 1; } };
  const ocu = { ...fakeBackend(() => ({ content: [{ type: "text", text: "ocu" }] })), restart: async () => { ocuRestarts += 1; } };
  const router = new RoutingBackend({
    cua, ocu,
    discover: async () => ({ cua: cuaOk, ocu: ocuOk }),
    lockState: async () => "locked",
  });
  await router.restart();
  assert.equal(ocuRestarts, 1);
  assert.equal(cuaRestarts, 0);
  // The locked retry dispatches to the fresh OCU process with no spurious switch note.
  const result = await router.callTool("list_windows", {});
  assert.equal(result.content[0]?.text, "ocu");
  assert.deepEqual(ocu.calls, ["list_windows"]);
  // No OCU wired: restart is a no-op, not a throw.
  const cuaOnly = new RoutingBackend({
    cua,
    discover: async () => ({ cua: cuaOk, ocu: absent("ocu") }),
    lockState: async () => "unlocked",
  });
  await cuaOnly.restart();
  assert.equal(cuaRestarts, 0);
});
