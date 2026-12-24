import test from "node:test";
import assert from "node:assert/strict";
import { runMacComputerDoctor } from "./mac-doctor.js";

const makeStatus = (accessibilityTrusted: boolean, screenCaptureGranted: boolean) => JSON.stringify({
  accessibilityTrusted, screenCaptureGranted, allGranted: accessibilityTrusted && screenCaptureGranted,
  missingPermissions: [...(!accessibilityTrusted ? ["accessibility"] : []), ...(!screenCaptureGranted ? ["screenRecording"] : [])],
  platform: "macos", upstreamField: "preserved",
});
const missing = makeStatus(false, false);
const granted = makeStatus(true, true);
const accessibility = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const screen = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

function fixture(options: { terminal?: boolean; states?: string[]; answers?: string[]; openRawError?: boolean } = {}) {
  const optionsStatus = options.states ?? [missing, granted];
  const stdout: string[] = [], opened: string[] = [], prompts: string[] = [], revealed: string[] = [];
  let checks = 0;
  return {
    stdout, opened, prompts, revealed,
    probes: () => checks,
    run: (args: string[]) => runMacComputerDoctor(args, {
      isTerminal: options.terminal ?? true,
      write: text => { stdout.push(text); },
      question: async prompt => { prompts.push(prompt); return options.answers?.[prompts.length - 1] ?? ""; },
    }, {
      runtime: async () => "/verified/Open Computer Use.app/Contents/MacOS/OpenComputerUse",
      status: async () => optionsStatus[Math.min(checks++, optionsStatus.length - 1)]!,
      openPane: async path => { opened.push(path); if (options.openRawError) throw new Error("test cannot open"); },
      revealApp: async path => { revealed.push(path); },
    }),
  };
}

test("the foreground command emits readable lines and opens the two missing sections in order", async () => {
  const f = fixture();
  await f.run([]);
  assert.deepEqual(f.opened, [accessibility, screen]);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.probes(), 2);
  assert.match(f.stdout.join(""), /Accessibility: not detected\n  Screen & System Audio Recording: not detected\n/);
  assert.match(f.stdout.join(""), /Runtime: \/verified\/Open Computer Use.app\n/);
  assert.match(f.stdout.join(""), /Accessibility: granted\n  Screen & System Audio Recording: granted\n/);
});

test("piped and --json output preserve compact upstream JSON and never prompt or open settings", async () => {
  for (const [args, terminal] of [[[], false], [["--json"], true]] as const) {
    const f = fixture({ terminal });
    await f.run([...args]);
    const payload = JSON.parse(f.stdout.join(""));
    assert.equal(payload.accessibilityTrusted, false);
    assert.equal(payload.upstreamField, "preserved");
    assert.match(payload.settingsCommands.accessibility, /Privacy_Accessibility/);
    assert.match(payload.settingsCommands.screenRecording, /Privacy_ScreenCapture/);
    assert.deepEqual(f.opened, []);
    assert.deepEqual(f.prompts, []);
    assert.equal(f.probes(), 1);
  }
});

test("--open-settings jumps to missing panes even headless and prints copyable commands", async () => {
  const headless = fixture({ terminal: false });
  await headless.run(["--open-settings"]);
  assert.deepEqual(headless.opened, [accessibility, screen]);
  assert.deepEqual(headless.prompts, []);
  assert.deepEqual(headless.revealed, ["/verified/Open Computer Use.app"]);
  const grantedRun = fixture({ terminal: false, states: [granted] });
  await grantedRun.run(["--open-settings"]);
  assert.deepEqual(grantedRun.opened, []);
  const tty = fixture({ states: [missing, granted] });
  await tty.run(["--open-settings"]);
  assert.deepEqual(tty.opened, [accessibility, screen]);
  assert.match(tty.stdout.join(""), /Open Accessibility settings: open "x-apple\.systempreferences:[^"]*Privacy_Accessibility"/);
});

test("already granted does not open settings automatically, but --guide explicitly opens both", async () => {
  const f = fixture({ states: [granted] });
  await f.run([]);
  assert.deepEqual(f.opened, []);
  await f.run(["--guide"]);
  assert.deepEqual(f.opened, [accessibility, screen]);
});

test("the guide opens only the missing category; cancellation never opens the second pane", async () => {
  const onlyScreen = fixture({ states: [makeStatus(true, false), granted] });
  await onlyScreen.run([]);
  assert.deepEqual(onlyScreen.opened, [screen]);
  const cancel = fixture({ answers: ["q"] });
  await cancel.run([]);
  assert.deepEqual(cancel.opened, [accessibility]);
  assert.equal(cancel.probes(), 1);
});

test("when opening Settings fails the terminal fallback still guides a user and does not claim success", async () => {
  const f = fixture({ states: [missing], openRawError: true });
  await f.run([]);
  assert.match(f.stdout.join(""), /Could not open System Settings automatically/);
  assert.match(f.stdout.join(""), /If both switches are already enabled/);
  assert.doesNotMatch(f.stdout.join(""), /Accessibility: granted/);
});

test("unknown statuses remain unknown; forced guide cannot run headless or alongside --json", async () => {
  const unknown = fixture({ states: ["not a status"] });
  await unknown.run([]);
  assert.match(unknown.stdout.join(""), /status unavailable/);
  assert.deepEqual(unknown.opened, []);
  const json = fixture({ states: ["not a status"] });
  await json.run(["--json"]);
  assert.equal(JSON.parse(json.stdout.join("")).error, "permission_check_failed");
  const headless = fixture({ terminal: false });
  await assert.rejects(headless.run(["--guide"]), /needs an interactive terminal/);
  await assert.rejects(headless.run(["--guide", "--json"]), /cannot be combined/);
  assert.deepEqual(headless.opened, []);
});

test("--open-settings <pane> opens the named pane even when granted; all opens both", async () => {
  const one = fixture({ terminal: false, states: [granted] });
  await one.run(["--open-settings", "screen-recording"]);
  assert.deepEqual(one.opened, [screen]);
  const both = fixture({ terminal: false, states: [granted] });
  await both.run(["--open-settings=all"]);
  assert.deepEqual(both.opened, [accessibility, screen]);
  const bad = fixture({ terminal: false, states: [granted] });
  await assert.rejects(bad.run(["--open-settings=bogus"]), /takes accessibility/);
});
