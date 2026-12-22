import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { agentHelp, agentHelpView, resolveMenu } from "./agent-help.js";
import { VERSION } from "./version.js";

const execute = promisify(execFile);
const entry = fileURLToPath(new URL("./index.js", import.meta.url));
test("Agent help runs offline without authentication or credential-store access", async () => {
  const result = await execute(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), "help", "--agent", "--json"], {
    env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url" },
  });
  assert.equal(result.stderr, "");
  const help = JSON.parse(result.stdout) as { schemaVersion: string; cliVersion: string; commands: { id: string; usage: string; effect: string; purpose: string }[] };
  assert.equal(help.schemaVersion, "frely.cli.agent-help.v1");
  assert.equal(help.cliVersion, VERSION);
  const mcp = help.commands.find(command => command.id === "link.on");
  assert.equal(mcp?.effect, "authorization-if-needed");
  assert.match(mcp!.purpose, /browser approval/);
  assert.ok(help.commands.some(command => command.id === "item.call"));
  assert.ok(help.commands.some(command => command.id === "agent.setup"));
  for (const removed of ["whoami", "key.budget", "agent.invoke", "mcp.renew", "mcp.revoke", "mcp.service", "provider.finalize"]) {
    assert.ok(!help.commands.some(command => command.id === removed), removed);
  }
  assert.equal(help.commands.find(command => command.id === "doctor")?.usage, "frely doctor [-v] [--json] | frely doctor computer [--json | --guide | --open-settings] | frely doctor agent [<id>] [--json]");
  assert.ok(!help.commands.some(command => ["status"].includes(command.id)));
  const ordinary = await execute(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), "--help"]);
  assert.ok(ordinary.stdout.includes("frely help --agent --json"));
  // The root is a menu: options with one-line summaries, no parameter syntax.
  assert.match(ordinary.stdout, /^ {2}item {2,}/mu);
  assert.ok(!ordinary.stdout.includes("frely item status"));
  for (const removed of ["frely share "]) assert.ok(!ordinary.stdout.includes(removed), removed);
  for (const hidden of ["frely mcp serve", "frely mcp stdio", "frely network", "frely whoami", "frely key"]) assert.ok(!ordinary.stdout.includes(hidden), hidden);
});

test("item status argument failures are JSON and never echo unsupported secret arguments", async () => {
  try {
    await execute(process.execPath, [fileURLToPath(new URL("./index.js", import.meta.url)), "item", "status", "--api-key", "synthetic-argv-key", "--json"]);
    assert.fail("must reject unsupported credential input");
  } catch (error) {
    const result = error as Error & { stdout: string; stderr: string; code: number };
    assert.equal(result.code, 1);
    assert.equal(result.stderr, "");
    assert.equal(JSON.parse(result.stdout).ok, false);
    assert.ok(!result.stdout.includes("synthetic-argv-key"));
  }
});

test("agent help lists the mcp workspace subcommands", () => {
  const ids = agentHelp().commands.map((command: { id: string }) => command.id);
  for (const id of ["link.workspace.list", "link.workspace.add", "link.workspace.remove", "link.local.list", "link.local.add", "link.local.remove"]) assert.ok(ids.includes(id));
  assert.ok(!ids.includes("link.workspace"));
});

test("command groups without a direct action print their subcommands offline", async () => {
  const cases: Array<[string[], RegExp]> = [
    [["link"], /^ {2}on {2,}/mu],
    [["link", "workspace"], /^ {2}list {2,}/mu],
    [["link", "local"], /^ {2}list {2,}/mu],
    [["item"], /^ {2}call {2,}/mu],
    [["item"], /^ {2}status {2,}/mu],
    [["service"], /^ {2}share {2,}/mu],
    [["provider"], /^ {2}list {2,}/mu],
    [["api"], /^ {2}list {2,}/mu],
    [["agent"], /^ {2}run {2,}/mu],
    [["task"], /^ {2}local {2,}/mu],
    [["self"], /^ {2}update {2,}/mu],
    [["app"], /^ {2}status {2,}/mu],
    [["link", "computer"], /^ {2}locked-use {2,}/mu],
    [["vault"], /^ {2}login {2,}/mu],
    [["model"], /^ {2}serve {2,}/mu],
  ];
  for (const [args, expected] of cases) {
    const result = await execute(process.execPath, [entry, ...args], {
      env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url", XDG_CONFIG_HOME: "/nonexistent-frely-test" },
    });
    assert.equal(result.stderr, "", args.join(" "));
    assert.match(result.stdout, expected, args.join(" "));
  }
});

test("agent help summary is a short grouped index without internal commands", async () => {
  const run = (...args: string[]) => execute(process.execPath, [entry, "help", "--agent", "--json", ...args], {
    env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url" },
  });
  const full = (await run()).stdout;
  const summary = (await run("--summary")).stdout;
  // Raised from 9600 when the model endpoint group (frely model serve|status|stop) was added, from 10000
  // when personal Skill subscriptions (frely item subscribe|unsubscribe|subscriptions) were added, and
  // from 10400 when skill sync (frely item sync) was added.
  assert.ok(summary.length < 10_600, `summary is ${summary.length} chars`);
  assert.ok(summary.length < full.length / 2);
  const index = JSON.parse(summary) as { view: string; instructions: string[]; groups: { key: string; commands: string[] }[] };
  assert.equal(index.view, "summary");
  assert.ok(index.instructions.length > 0);
  const lines = index.groups.flatMap((group) => group.commands);
  assert.ok(lines.some((line) => line.startsWith("item.call [remote-call] ")));
  for (const hidden of ["mcp.serve", "mcp.stdio", "computer.mcp", "network"]) assert.ok(!lines.some((line) => line.startsWith(`${hidden} `)), hidden);
  assert.ok(!index.groups.some((group) => group.key === "internal"));
  const all = JSON.parse((await run("--summary", "--all")).stdout) as { groups: { key: string; commands: string[] }[] };
  assert.ok(all.groups.flatMap((group) => group.commands).some((line) => line.startsWith("network ")));
});

test("agent help by group or id returns full entries with examples", async () => {
  const run = (name: string) => execute(process.execPath, [entry, "help", "--agent", "--json", name], {
    env: { ...process.env, FRELY_CREDENTIAL_STORE: "intentionally-invalid", FRELY_RELAY_URL: "not-a-url" },
  });
  type Entry = { id: string; usage: string; group: string; examples?: string[]; confirm?: string };
  const services = JSON.parse((await run("service")).stdout) as { commands: Entry[] };
  assert.ok(services.commands.length > 5 && services.commands.every((command) => command.id.startsWith("service.")));
  assert.ok(services.commands.find((command) => command.id === "service.share.http"));
  const runs = JSON.parse((await run("results")).stdout) as { commands: Entry[] };
  assert.deepEqual(runs.commands.map((command) => command.id).sort(), ["result", "result.cancel", "result.list"]);
  const one = JSON.parse((await run("api")).stdout) as { commands: Entry[] };
  const items = JSON.parse((await run("items")).stdout) as { commands: Entry[] };
  assert.ok(items.commands.find((command) => command.id === "item.call")?.examples?.length, "the items group includes item.call with examples");
  assert.match(one.commands.find((command) => command.id === "api")?.confirm ?? "", /Credit/);
  await assert.rejects(run("nope"), (error: Error & { stdout: string; code: number }) => {
    assert.equal(error.code, 1);
    const body = JSON.parse(error.stdout) as { ok: boolean; known: string[] };
    assert.equal(body.ok, false);
    assert.ok(body.known.includes("service"));
    return true;
  });
});

test("every agent help command belongs to a group and examples point at real commands", () => {
  for (const [name, id] of [["service", "service.list"], ["item", "item.status"], ["item", "item.call"], ["results", "result"], ["link", "link.on"], ["device", "device.run"], ["agent", "agent.run"], ["task", "task.local.add"]] as const) {
    const result = agentHelpView({ name });
    assert.ok(result.ok);
    const commands = (result.value as { commands: { id: string; group: string; examples?: string[] }[] }).commands;
    assert.ok(commands.some((command) => command.id === id), `${name} lists ${id}`);
  }
  const internal = (agentHelpView({ name: "internal" }).value as { commands: { id: string }[] }).commands.map((command) => command.id).sort();
  assert.deepEqual(internal, ["item.run", "network"]);
  for (const id of ["login", "api", "item.call", "item.install", "link.on", "device.permission", "service.share.http"]) {
    const entry = (agentHelpView({ name: id }).value as { commands: { id: string; examples?: string[] }[] }).commands.find((command) => command.id === id);
    assert.ok(entry?.examples?.length, `${id} has examples`);
    for (const example of entry!.examples!) assert.ok(/^(frely |printf .*\| frely )/u.test(example), `${id}: ${example}`);
  }
});

test("the vault help and the site_login tool both say how to save a new login, and that no CLI command writes the vault", async () => {
  const { SITE_LOGIN } = await import("./runtime/mcp.js");
  const vault = agentHelp().commands.find((command: { id: string }) => command.id === "vault");
  assert.match(vault!.purpose, /vault_item/);
  assert.match(vault!.purpose, /no CLI command that writes the vault/);
  assert.match(JSON.stringify(SITE_LOGIN), /vault_item/);
});

test("menu rule: a parent lists options, a leaf lists parameters under -h", () => {
  const root = resolveMenu([]);
  assert.equal(root?.exitCode, 0);
  assert.match(root!.text, /^ {2}device {2,}Control your other Frely devices$/mu);
  for (const line of root!.text.split("\n")) {
    if (/^ {2}\S+ {2,}/u.test(line)) assert.doesNotMatch(line, /\[--</u, line);
  }
  const device = resolveMenu(["device"]);
  assert.equal(device?.exitCode, 0);
  assert.match(device!.text, /^ {2}run {2,}Run a command on a device$/mu);
  assert.equal(resolveMenu(["device", "-h"])?.text, device!.text);
  const run = resolveMenu(["device", "run", "-h"]);
  assert.equal(run?.exitCode, 0);
  assert.match(run!.text, /Usage: frely device run <device> \[--cwd <dir>\]/u);
  assert.doesNotMatch(run!.text, /frely device list/u);
  // Hybrid commands keep their bare default action; -h shows parameters and options.
  assert.equal(resolveMenu(["doctor"]), undefined);
  assert.equal(resolveMenu(["result"]), undefined);
  assert.match(resolveMenu(["doctor", "-h"])!.text, /^ {2}computer {2,}/mu);
  // Unknown subcommands list the options and fail; hidden commands still run.
  const unknown = resolveMenu(["device", "nosuch"]);
  assert.equal(unknown?.exitCode, 2);
  assert.match(unknown!.text, /Unknown command: frely device nosuch/u);
  assert.equal(resolveMenu(["link", "computer", "mcp"]), undefined);
  assert.equal(resolveMenu(["item", "run", "script", "-h"]), undefined);
  assert.equal(resolveMenu(["item", "__worker", "run-id"]), undefined);
  // -h for a subprocess is data, not help.
  assert.equal(resolveMenu(["device", "run", "box", "--", "cmd", "-h"]), undefined);
  assert.equal(resolveMenu(["device", "grep", "box:/tmp", "-h"]), undefined);
});

test("a leaf missing its parameters fails and hints at -h", async () => {
  await assert.rejects(execute(process.execPath, [entry, "device", "run"]), (error: Error & { stderr: string; code: number }) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /Usage: frely device run/u);
    assert.match(error.stderr, /Run 'frely device run -h' for parameters\./u);
    return true;
  });
});
