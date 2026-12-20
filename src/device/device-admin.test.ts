import assert from "node:assert/strict";
import test from "node:test";
import {
  createDeviceAdminHub,
  isDeviceAdminToolCall,
  DEVICE_ADMIN_META_KEY,
  type DeviceAdminDeps,
  type DoctorReportLike,
} from "./device-admin.js";

const signal = new AbortController().signal;
const proof = (action: string, extra: Record<string, unknown> = {}) => ({ [DEVICE_ADMIN_META_KEY]: { approvalId: "appr_1", action, ...extra } });

const report: DoctorReportLike = {
  ok: false,
  version: "1.2.3",
  checkedAt: "2026-12-21T00:00:00.000Z",
  summary: {
    installation: "standalone: /Users/someone/.local/bin/frely",
    update: "1.2.3 → 1.3.0. Run frely self update.",
    account: "owner@example.com (stored)",
    mcp: "Configured (local); expires 2027-01-01T00:00:00.000Z",
    service: "Running",
    connection: "Connected (recent heartbeat)",
  },
  checks: [
    { name: "runtime", status: "pass", ok: true, detail: "v24.0.0" },
    { name: "account", status: "pass", ok: true, detail: "owner@example.com (user_1); stored, not checked online" },
    { name: "installation", status: "info", ok: true, detail: "standalone: /Users/someone/.local/bin/frely" },
    { name: "connection", status: "fail", ok: false, detail: "Unknown: no recent heartbeat for this account/device. Run frely doctor -v." },
  ],
  update: {
    state: "available",
    currentVersion: "1.2.3",
    latestVersion: "1.3.0",
    message: "1.2.3 → 1.3.0. Run frely self update.",
    installation: { method: "standalone" },
  },
};

function hub(over: Partial<DeviceAdminDeps> = {}) {
  return createDeviceAdminHub({
    version: "1.2.3",
    upgrade: async () => ({ outcome: "current", target: "1.2.3" }),
    doctor: async () => report,
    sleep: async () => {},
    ...over,
  });
}

test("an agent calling device_admin directly, or with a stamp for another action/device, is refused", async () => {
  const admin = hub({ deviceId: "dev_1" });
  await assert.rejects(admin.handle({ action: "upgrade" }, undefined, signal), /owner channel/u);
  await assert.rejects(admin.handle({ action: "upgrade" }, {}, signal), /owner channel/u);
  await assert.rejects(admin.handle({ action: "upgrade" }, proof("doctor"), signal), /owner channel/u);
  await assert.rejects(admin.handle({ action: "upgrade" }, { [DEVICE_ADMIN_META_KEY]: { action: "upgrade" } }, signal), /owner channel/u);
  await assert.rejects(admin.handle({ action: "upgrade" }, proof("upgrade", { url: "http://127.0.0.1:3000" }), signal), /owner channel/u);
  await assert.rejects(admin.handle({ action: "upgrade" }, proof("upgrade", { deviceId: "dev_2" }), signal), /owner channel/u);
  await assert.rejects(admin.handle({ action: "upgrade", device: "dev_2" }, proof("upgrade"), signal), /different device/u);
  await assert.rejects(admin.handle({ action: "restart" }, proof("restart"), signal), /action must be/u);
  await assert.rejects(admin.handle({ action: "upgrade", version: "9.9.9" }, proof("upgrade"), signal), /only action/u);
  const ok = await admin.handle({ action: "upgrade", device: "dev_1" }, proof("upgrade", { deviceId: "dev_1" }), signal) as { ok: boolean };
  assert.equal(ok.ok, true);
});

test("upgrade already current and upgrade installed answer the agreed shape", async () => {
  const current = await hub().handle({ action: "upgrade" }, proof("upgrade"), signal);
  assert.deepEqual(current, {
    ok: true, state: "current", fromVersion: "1.2.3", toVersion: "1.2.3", daemonSwitched: false,
    message: "Frely 1.2.3 is already up to date.",
  });

  let runs = 0;
  const admin = hub({ upgrade: async () => { runs++; return { outcome: "updated", target: "1.3.0" }; } });
  const [first, second] = await Promise.all([
    admin.handle({ action: "upgrade" }, proof("upgrade"), signal),
    admin.handle({ action: "upgrade" }, proof("upgrade"), signal),
  ]) as [Record<string, unknown>, Record<string, unknown>];
  assert.equal(first.ok, true);
  assert.equal(first.state, "updated");
  assert.equal(first.fromVersion, "1.2.3");
  assert.equal(first.toVersion, "1.3.0");
  assert.equal(first.daemonSwitched, false);
  assert.match(String(first.message), /restarts into it/u);
  assert.deepEqual(second, first);
  // A repeat after the swap answers the same result instead of installing the same release again.
  assert.deepEqual(await admin.handle({ action: "upgrade" }, proof("upgrade"), signal), first);
  assert.equal(runs, 1);
});

test("upgrade waits out a busy device, then answers busy, manual, unsupported and failed explicitly", async () => {
  let attempts = 0;
  const waiting = hub({ upgrade: async () => (++attempts < 3 ? { outcome: "busy" } : { outcome: "updated", target: "1.3.0" }) });
  const waited = await waiting.handle({ action: "upgrade" }, proof("upgrade"), signal) as { ok: boolean; state: string };
  assert.deepEqual([waited.ok, waited.state, attempts], [true, "updated", 3]);

  let clock = 0;
  const busy = hub({
    busyWaitMs: 2_000,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    upgrade: async () => ({ outcome: "busy", target: "1.3.0" }),
  });
  const busyResult = await busy.handle({ action: "upgrade" }, proof("upgrade"), signal) as Record<string, unknown>;
  assert.deepEqual([busyResult.ok, busyResult.state, busyResult.toVersion, busyResult.daemonSwitched], [false, "busy", "1.3.0", false]);

  const manual = await hub({ upgrade: async () => ({ outcome: "manual", target: "1.3.0", command: "npm i -g frely-cli@1.3.0" }) })
    .handle({ action: "upgrade" }, proof("upgrade"), signal) as Record<string, unknown>;
  assert.deepEqual([manual.ok, manual.state, manual.command], [false, "manual", "npm i -g frely-cli@1.3.0"]);

  for (const outcome of ["unsupported", "unsupported_service", "failed"] as const) {
    const result = await hub({ upgrade: async () => ({ outcome, target: "1.3.0" }) })
      .handle({ action: "upgrade" }, proof("upgrade"), signal) as Record<string, unknown>;
    assert.deepEqual([result.ok, result.state, result.daemonSwitched], [false, outcome, false], outcome);
    assert.ok(String(result.message).length > 0, outcome);
  }

  const pending = await hub({ upgrade: async () => ({ outcome: "pending_restart", target: "1.3.0" }) })
    .handle({ action: "upgrade" }, proof("upgrade"), signal) as Record<string, unknown>;
  assert.deepEqual([pending.ok, pending.state, pending.daemonSwitched], [true, "pending_restart", false]);
});

test("doctor returns version, daemon and connection state without the account email or local paths", async () => {
  const admin = hub({ lastUpgrade: () => ({ state: "failed", target: "1.3.0", at: "2026-12-20T00:00:00.000Z" }) });
  const result = await admin.handle({ action: "doctor" }, proof("doctor"), signal) as Record<string, any>;
  assert.equal(result.ok, false);
  assert.equal(result.version, "1.2.3");
  assert.equal(result.daemon, "Running");
  assert.equal(result.connection, "Connected (recent heartbeat)");
  assert.deepEqual(result.update, {
    state: "available", currentVersion: "1.2.3", latestVersion: "1.3.0", installation: "standalone",
    message: "1.2.3 → 1.3.0. Run frely self update.",
  });
  assert.equal(result.lastUpgrade.state, "failed");
  assert.equal(result.summary.account, "Configured (stored)");
  assert.equal(result.summary.installation, "standalone");
  assert.equal(result.checks.length, 4);
  const text = JSON.stringify(result);
  assert.ok(!text.includes("owner@example.com"), text);
  assert.ok(!text.includes("/Users/someone"), text);
});

test("only a tools/call naming device_admin is recognized for the maintenance-gate exemption", () => {
  assert.equal(isDeviceAdminToolCall({ method: "tools/call", params: { name: "device_admin", arguments: { action: "upgrade" } } }), true);
  assert.equal(isDeviceAdminToolCall({ method: "tools/call", params: { name: "process" } }), false);
  assert.equal(isDeviceAdminToolCall({ method: "tools/list", params: { name: "device_admin" } }), false);
  assert.equal(isDeviceAdminToolCall(null), false);
  assert.equal(isDeviceAdminToolCall("device_admin"), false);
});
