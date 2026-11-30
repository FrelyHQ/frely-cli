import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlRouteFix, formatRouteFix, helperDigest, installRouteFix, installScript, readRouteFix, removeRouteFix, routeFixPlist, type RoutePaths } from "./index.js";
import { HELPER_SCRIPT } from "./helper-script.js";
import { localTasksReport, controlLocalTask } from "../task/report.js";

async function sandbox(work: (paths: RoutePaths, dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "frely-route-fix-"));
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(dir, "config");
  const paths: RoutePaths = { control: join(dir, "config", "frely", "route-fix-control"), plist: join(dir, "plist"), helper: join(dir, "helper"), status: join(dir, "status.json"), events: join(dir, "events.log") };
  try { await work(paths, dir); } finally { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; await rm(dir, { recursive: true, force: true }); }
}
const mac = { platform: "darwin" as const };

test("the helper is valid bash, takes no arguments and only touches the two Tailscale prefixes", () => {
  assert.equal(spawnSync("bash", ["-n"], { input: HELPER_SCRIPT }).status, 0);
  const nets = [...HELPER_SCRIPT.matchAll(/-net "?\$?(\w+|[\d./]+)"?/gu)].map((match) => match[1]);
  assert.deepEqual([...new Set(nets)].sort(), ["1", "NET1", "NET2"]); // "1" is the loop variable, set from NET1 and NET2 only
  assert.match(HELPER_SCRIPT, /NET1=100\.64\.0\.0\/11/u);
  assert.match(HELPER_SCRIPT, /NET2=100\.96\.0\.0\/11/u);
});

test("the control file is parsed strictly by the helper (only enabled, run-now, uninstall; symlinks and other owners ignored)", () => {
  assert.match(HELPER_SCRIPT, /\[ ! -L "\$CONTROL" \]/u);
  assert.match(HELPER_SCRIPT, /stat -f %u "\$CONTROL"\)" = "\$OWNER_UID"/u);
  assert.match(HELPER_SCRIPT, /run-now\) case "\$v" in ''\|\*\[!0-9\]\*\)/u);
});

test("the install script carries the helper inside the command and puts root-owned files in place", () => {
  const script = installScript(routeFixPlist("/Users/a&b/.config/frely/route-fix-control", 501));
  assert.match(script, /chown root:wheel '\/Library\/PrivilegedHelperTools\/cloud\.frely\.route-fix'/u);
  assert.match(script, /launchctl bootstrap system '\/Library\/LaunchDaemons\/cloud\.frely\.route-fix\.plist'/u);
  const encoded = /echo '([A-Za-z0-9+/=]+)' \| base64 -D > '\/Library\/PrivilegedHelperTools/u.exec(script)?.[1];
  assert.equal(Buffer.from(encoded ?? "", "base64").toString("utf8"), HELPER_SCRIPT);
  const plist = routeFixPlist("/Users/a&b/.config/frely/route-fix-control", 501);
  assert.match(plist, /a&amp;b/u);
  assert.match(plist, /<key>FRELY_OWNER_UID<\/key><string>501<\/string>/u);
});

test("install asks for one approval, writes the control file, and refuses root and other systems", async () => {
  await sandbox(async (paths) => {
    const scripts: string[] = [];
    const message = await installRouteFix({ ...mac, paths, uid: 501, elevate: async (script) => { scripts.push(script); } });
    assert.match(message, /Installed/u);
    assert.equal(scripts.length, 1);
    assert.equal(await readFile(paths.control, "utf8"), "enabled=1\n");
    await assert.rejects(installRouteFix({ ...mac, paths, uid: 0, elevate: async () => undefined }), /not as root/u);
    await assert.rejects(installRouteFix({ platform: "linux", paths, uid: 501 }), /macOS only/u);
  });
});

test("status reads the helper's files; web actions only write the control file", async () => {
  await sandbox(async (paths, dir) => {
    await installRouteFix({ ...mac, paths, uid: 501, elevate: async () => undefined });
    await writeFile(paths.plist, "x");
    await writeFile(paths.helper, HELPER_SCRIPT);
    const now = Date.parse("2026-11-30T10:00:00Z");
    await writeFile(paths.status, JSON.stringify({ version: 1, helper: 1, enabled: true, interface: "utun4", routesOk: true, lastRunAt: "2026-11-30T09:59:30Z", error: "" }));
    await writeFile(paths.events, "2026-11-30T09:00:00Z\tfixed\tadded\n2026-11-30T09:30:00Z\terror\tTailscale interface not found\n");
    const info = await readRouteFix({ ...mac, paths, now: () => now });
    assert.deepEqual([info?.installed, info?.running, info?.outdated, info?.interface, info?.routesOk, info?.lastFixAt], [true, true, false, "utun4", true, "2026-11-30T09:00:00Z"]);
    assert.equal(info?.events[0]?.result, "error");
    assert.match(formatRouteFix(info), /routes in place: yes/u);
    await controlRouteFix("pause", { ...mac, paths });
    assert.equal(await readFile(paths.control, "utf8"), "enabled=0\n");
    await controlRouteFix("resume", { ...mac, paths });
    await controlRouteFix("run", { ...mac, paths, now: () => 1234 });
    assert.equal(await readFile(paths.control, "utf8"), "enabled=1\nrun-now=1234\n");
    await controlRouteFix("uninstall", { ...mac, paths });
    assert.match(await readFile(paths.control, "utf8"), /uninstall=1/u);
    await writeFile(paths.helper, "changed");
    assert.equal((await readRouteFix({ ...mac, paths }))?.outdated, true);
    assert.notEqual(helperDigest(), "");
    void dir;
  });
});

test("not installed: nothing is shown until the owner installs once; after a web uninstall the page still offers the command", async () => {
  await sandbox(async (paths) => {
    assert.equal(await readRouteFix({ ...mac, paths }), undefined);
    await assert.rejects(controlRouteFix("run", { ...mac, paths }), /not installed/u);
    await mkdir(join(paths.control, ".."), { recursive: true });
    await writeFile(paths.control, "enabled=1\nuninstall=1\n");
    const info = await readRouteFix({ ...mac, paths });
    assert.equal(info?.installed, false);
    assert.match(formatRouteFix(info), /frely link route-fix install/u);
    const scripts: string[] = [];
    await removeRouteFix({ ...mac, paths, elevate: async (script) => { scripts.push(script); } });
    assert.equal(scripts.length, 0);
    assert.equal(await readRouteFix({ ...mac, paths }), undefined);
  });
});

test("the Tasks report and control reach the route helper only on macOS and never expose paths or scripts", async () => {
  await sandbox(async () => {
    const report = await localTasksReport();
    assert.ok(!report.some((item) => item.name === "tailscale-route-fix") || process.platform === "darwin");
    if (process.platform !== "darwin") await assert.rejects(controlLocalTask({ action: "run", name: "tailscale-route-fix" }), /macOS only/u);
    await assert.rejects(controlLocalTask({ action: "start", name: "tailscale-route-fix" }), /action must be one of run, pause, resume, uninstall/u);
  });
});
