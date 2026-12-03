import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "node:test";

// Preloaded by scripts/test.mjs (node --test --import). Gives every test a private
// XDG_CONFIG_HOME so state kept under ~/.config/frely (MCP authorization, the workspace
// registry, ...) can neither leak between tests nor touch the real user profile.
// Command-execution tests exercise process handling, not the OS sandbox, which fails closed on hosts that cannot run it
// (Windows, Linux without bubblewrap). sandbox.test.ts sets FRELY_SANDBOX itself where it matters.
process.env.FRELY_SANDBOX = "off";

let previous: string | undefined;
let directory: string | undefined;

beforeEach(() => {
  previous = process.env.XDG_CONFIG_HOME;
  directory = mkdtempSync(join(tmpdir(), "frely-test-config-"));
  process.env.XDG_CONFIG_HOME = directory;
  // The run work area (~/Frely/.work) must never be created in the real home folder by a test.
  process.env.FRELY_WORK_DIR = join(directory, "work");
  process.env.FRELY_TASKS_DIR = join(directory, "tasks-home");
});

afterEach(() => {
  if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = previous;
  delete process.env.FRELY_WORK_DIR;
  delete process.env.FRELY_TASKS_DIR;
  if (directory) rmSync(directory, { recursive: true, force: true });
});
