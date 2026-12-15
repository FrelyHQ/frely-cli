import assert from "node:assert/strict";
import test from "node:test";
import { runDesktopCommand } from "./command.js";

test("other systems are told desktop takeover is macOS only for now", { skip: process.platform === "darwin" }, async () => {
  assert.match(await runDesktopCommand(["on"]), /macOS only/u);
  assert.equal(await runDesktopCommand(["status", "--json"]), `${JSON.stringify({ supported: false })}\n`);
});

test("no subcommand prints the usage and an unknown one is refused with it", async () => {
  assert.match(await runDesktopCommand([]), /frely link desktop on\|off\|status/u);
  await assert.rejects(runDesktopCommand(["bogus"]), /Unknown desktop command[\s\S]*frely link desktop on\|off\|status/u);
});
