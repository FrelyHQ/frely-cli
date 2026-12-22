import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { normalizeLinkArgs } from "./mcp-command.js";

const execute = promisify(execFile);
const entry = fileURLToPath(new URL("./index.js", import.meta.url));

test("link accepts the documented short entry and explicit subcommands", () => {
  // A bare group has no action of its own and prints the usage.
  assert.deepEqual(normalizeLinkArgs(["link"]), ["link", "help"]);
  assert.deepEqual(normalizeLinkArgs(["link", "on", "--workspace", "/project with spaces", "--days", "90"]), ["link", "on", "--workspace", "/project with spaces", "--days", "90"]);
  assert.deepEqual(normalizeLinkArgs(["link", "on", "--json"]), ["link", "on", "--json"]);
  assert.deepEqual(normalizeLinkArgs(["link", "status", "--json"]), ["link", "status", "--json"]);
  // One switch, on/off: there is no start or stop.
  assert.throws(() => normalizeLinkArgs(["link", "stop"]), /Unknown link command/);
  assert.throws(() => normalizeLinkArgs(["link", "on", "--resume"]), /Unsupported option/);
  assert.throws(() => normalizeLinkArgs(["link", "off", "--json"]), /Unsupported link option/);
  assert.throws(() => normalizeLinkArgs(["link", "start"]), /Unknown link command/);
  // A bare group stays bare; the CLI prints its subcommands instead of listing.
  assert.deepEqual(normalizeLinkArgs(["link", "workspace"]), ["link", "workspace"]);
  for (const args of [
    ["link", "workspace", "list"],
    ["link", "workspace", "list", "--json"],
    ["link", "workspace", "add", "/project"],
    ["link", "on"],
    ["link", "status"],
    ["link", "off"],
    ["mcp", "stdio", "--workspace", "/project"],
    ["mcp", "serve", "--workspace", "/project", "--service-config-home", "/config", "--service-credential-store", "native"],
    ["mcp", "serve", "--standby", "--service-config-home", "/config", "--service-credential-store", "native"],
  ]) assert.deepEqual(normalizeLinkArgs(args), args);
});

test("the old frely mcp commands are gone except the internal serve/stdio and service stop/start", () => {
  for (const args of [["mcp"], ["mcp", "start"], ["mcp", "start", "--resume"], ["mcp", "stop"], ["mcp", "url"], ["mcp", "status"], ["mcp", "remove"], ["mcp", "workspace", "list"], ["mcp", "local", "list"], ["mcp", "help"]]) {
    assert.throws(() => normalizeLinkArgs(args), /frely link/, args.join(" "));
  }
  // Update scripts stop the installed service before an update and start it after.
  assert.deepEqual(normalizeLinkArgs(["mcp", "service", "start"]), ["mcp", "service", "start"]);
  assert.deepEqual(normalizeLinkArgs(["mcp", "service", "stop"]), ["mcp", "service", "stop"]);
});

test("MCP help works offline for the entry and subcommands", async () => {
  for (const args of [["link", "--help"], ["link", "help"], ["link"]]) {
    const result = await execute(process.execPath, [entry, ...args], {
      env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url" },
    });
    assert.equal(result.stderr, "");
    // A menu: options only, no parameter syntax on the option lines.
    assert.match(result.stdout, /^ {2}on {2,}/mu);
    assert.match(result.stdout, /^ {2}computer {2,}/mu);
    assert.match(result.stdout, /frely doctor/);
    assert.match(result.stdout, /Claude Code/);
    assert.doesNotMatch(result.stdout, /frely provider share/);
  }
  // A leaf's -h lists only that leaf's parameters.
  const off = await execute(process.execPath, [entry, "link", "off", "--help"], {
    env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url" },
  });
  assert.equal(off.stderr, "");
  assert.match(off.stdout, /Usage: frely link off\n/u);
  assert.doesNotMatch(off.stdout, /--workspace/u);
  const on = await execute(process.execPath, [entry, "link", "on", "-h"], {
    env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url" },
  });
  assert.match(on.stdout, /frely link on \[--workspace <path>\]/u);
});

test("a bare workspace add means the current directory", () => {
  assert.deepEqual(normalizeLinkArgs(["link", "workspace", "add"]), ["link", "workspace", "add", "."]);
});

test("invalid MCP arguments fail before login, authorization, service installation or credential access", async () => {
  for (const args of [
    ["link", "--workspace"],
    ["link", "--json"],
    ["link", "on", "--workspace"],
    ["link", "start"],
    ["link", "on", "--unknown", "synthetic-secret"],
    ["link", "on", "--days", "90", "--days", "365"],
    ["link", "setup"],
    ["link", "renew"],
    ["link", "revoke"],
    ["link", "off", "--force"],
    ["link", "workspace", "--json"],
    ["link", "workspace", "list", "--verbose"],
    ["link", "workspace", "remove"],
    ["link", "typo"],
    ["link", "service"],
    ["mcp", "start"],
    ["mcp", "remove"],
  ]) {
    await assert.rejects(execute(process.execPath, [entry, ...args], {
      env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url" },
    }), (error: unknown) => {
      const result = error as Error & { code: number; stdout: string; stderr: string };
      assert.ok(result.code === 1 || result.code === 2, `exit ${result.code}`); // unknown subcommands exit 2 with the menu
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /frely link|option|command/i);
      assert.doesNotMatch(result.stderr, /synthetic-secret|not-a-url|intentionally-invalid/);
      return true;
    });
  }
});

test("workspace add takes --primary or -p before or after the path; remove takes no flag", () => {
  assert.deepEqual(normalizeLinkArgs(["link", "workspace", "add", "/p", "--primary"]), ["link", "workspace", "add", "/p", "--primary"]);
  assert.deepEqual(normalizeLinkArgs(["link", "workspace", "add", "-p", "/p"]), ["link", "workspace", "add", "/p", "--primary"]);
  assert.deepEqual(normalizeLinkArgs(["link", "workspace", "add", "--primary"]), ["link", "workspace", "add", ".", "--primary"]);
  assert.throws(() => normalizeLinkArgs(["link", "workspace", "remove", "/p", "--primary"]), /Unsupported workspace remove option/);
  assert.throws(() => normalizeLinkArgs(["link", "workspace", "add", "/p", "--nope"]), /Unsupported workspace add option/);
  assert.throws(() => normalizeLinkArgs(["link", "workspace", "primary", "/p"]), /Unknown workspace command/);
});
