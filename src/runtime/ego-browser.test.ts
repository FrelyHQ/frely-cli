import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { EGO_IDENTIFIER, EGO_MACH_SERVICES, EGO_TEAM_ID, egoAuditLine, egoExecCommand, egoSandboxEnabled, parseEgoCommand, verifyEgoBinary } from "./ego-browser.js";

const HOME = "/Users/tester";

test("allowlisted ego-browser invocations parse to exact argv", () => {
  assert.deepEqual(parseEgoCommand("ego-browser skill", HOME)?.argv, ["skill"]);
  assert.deepEqual(parseEgoCommand("  ~/.local/bin/ego-browser --version  ", HOME)?.argv, ["--version"]);
  assert.deepEqual(parseEgoCommand("$HOME/.local/bin/ego-browser -h", HOME)?.argv, ["--help"]);
  if (process.platform !== "win32") assert.deepEqual(parseEgoCommand(`${join(HOME, ".local/bin/ego-browser")} help nodejs`, HOME)?.argv, ["help", "nodejs"]);
  assert.deepEqual(parseEgoCommand("ego-browser nodejs", HOME)?.argv, ["nodejs"]);
  const evaled = parseEgoCommand("ego-browser nodejs -e 'console.log(1)'", HOME);
  assert.deepEqual(evaled?.argv, ["nodejs", "-e", "console.log(1)"]);
  assert.equal(evaled?.script, "console.log(1)");
  const named = parseEgoCommand("ego-browser --ego-server-name=app-a nodejs --eval \"await listTaskSpaces()\"", HOME);
  assert.equal(named?.serverName, "app-a");
  assert.deepEqual(named?.argv, ["--ego-server-name=app-a", "nodejs", "-e", "await listTaskSpaces()"]);
  const heredoc = parseEgoCommand("ego-browser nodejs <<'EOF'\nconst x = 1;\nconsole.log(x);\nEOF", HOME);
  assert.deepEqual(heredoc?.argv, ["nodejs", "-e", "const x = 1;\nconsole.log(x);"]);
  assert.equal(heredoc?.subcommand, "nodejs");
});

test("upgrade, import and anything beyond one bare invocation stay on the generic path", () => {
  for (const command of [
    "ego-browser upgrade",
    "ego-browser import list",
    "ego-browser import --browser chrome",
    "ego-browser nodejs -e 'x' ; cat ~/.ssh/id_rsa",
    "ego-browser nodejs -e 'x' | tee out.txt",
    "ego-browser skill && ls",
    "ego-browser nodejs script.js",
    "ego-browser nodejs -e 'x' extra",
    "ego-browser --ego-server-name='a;rm' nodejs",
    "ego-browser --unknown",
    "ego-browser",
    "./ego-browser skill",
    "ego-browser nodejs <<'EOF'\nconsole.log(1)\nEOF\nls",
    "FOO=1 ego-browser skill",
    "ego-browser nodejs -e \"console.log($HOME)\"",
    "echo ego-browser skill",
  ]) {
    assert.equal(parseEgoCommand(command, HOME), undefined, command);
  }
});

test("the rewritten command is one quoted argv invocation", () => {
  const ego = parseEgoCommand("ego-browser nodejs -e 'console.log(`a b`)'", HOME)!;
  assert.equal(
    egoExecCommand("/Applications/ego lite.app/Helpers/ego-browser", ego),
    "exec '/Applications/ego lite.app/Helpers/ego-browser' 'nodejs' '-e' 'console.log(`a b`)'",
  );
  const quoted = parseEgoCommand(`ego-browser nodejs -e 'it'\\''s'`, HOME);
  assert.equal(quoted, undefined, "shell quote splicing is not a bare invocation");
});

test("owner opt-in comes from the environment or the config file, and defaults off", () => {
  assert.equal(egoSandboxEnabled({}, () => { throw new Error("missing"); }), false);
  assert.equal(egoSandboxEnabled({ FRELY_EGO_BROWSER_SANDBOX: "on" }, () => { throw new Error("missing"); }), true);
  assert.equal(egoSandboxEnabled({}, () => "on\n"), true);
  assert.equal(egoSandboxEnabled({}, () => "off\n"), false);
  assert.equal(egoSandboxEnabled({ FRELY_EGO_BROWSER_SANDBOX: "off" }, () => "on"), true, "the file is the owner's switch; env only adds");
});

test("identity check requires the Citro Labs signature inside the ego lite app", async () => {
  const missing = await verifyEgoBinary("/nonexistent-home-ego-test");
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.code, "EGO_NOT_INSTALLED");
});

test("mach services are the ego service and its named-instance prefix only", () => {
  assert.deepEqual([...EGO_MACH_SERVICES], [
    "com.citrolabs.ego.lite.ego-browser",
    "com.citrolabs.ego.lite.ego-browser.*",
  ]);
  assert.equal(EGO_TEAM_ID, "JGQLC6YQYJ");
  assert.equal(EGO_IDENTIFIER, "com.citrolabs.ego.ego-browser");
});

test("the audit line carries the script hash, never the script", () => {
  const ego = parseEgoCommand("ego-browser nodejs -e 'secretPageContent()'", HOME)!;
  const line = egoAuditLine(ego, "/Applications/ego lite.app/Helpers/ego-browser");
  assert.match(line, /ego-browser\.sandbox subcommand=nodejs/u);
  assert.match(line, /scriptSha256=[0-9a-f]{16}/u);
  assert.doesNotMatch(line, /secretPageContent/u);
});
