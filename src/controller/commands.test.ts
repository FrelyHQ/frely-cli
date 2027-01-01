import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Controller, ToolResult } from "./client.js";
import { controllerArguments, isNarrowFolderResource, PERMISSION_CHOICES, resolvePermissionMode, runControllerCommand, useControllerOpener, waitForPermission } from "./commands.js";
import { EXIT } from "./client.js";

const text = (value: unknown, extra: Partial<ToolResult> = {}): ToolResult => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...extra });

async function run(args: string[], reply: (name: string, input: Record<string, unknown>) => ToolResult, supportsPairing = true) {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const fake: Controller = { instructions: () => "Call device action=list first.", tools: async () => [{ name: "process", description: "Run things" }, { name: "read", annotations: { readOnlyHint: true } }, { name: "device", inputSchema: { properties: supportsPairing ? { prefillPairing: {} } : {} } }], call: async (name, input) => { calls.push({ name, input }); return reply(name, input); }, close: async () => undefined };
  const restore = useControllerOpener(async () => fake);
  let out = "", err = "";
  try {
    const code = await runControllerCommand(args, { out: (value) => { out += value; }, err: (value) => { err += value; } });
    return { code, out, err, calls };
  } finally { restore(); }
}

test("devices prints a table", async () => {
  const result = await run(["devices"], () => text({ devices: [{ id: "drd_1", name: "box", online: true, mcp: "active", workspaces: ["/home/a"] }, { id: "drd_2", name: "old", online: false, mcp: "none", workspaces: null }] }));
  assert.equal(result.code, EXIT.ok);
  assert.match(result.out, /box\tonline\tactive\t\/home\/a/u);
  assert.match(result.out, /old\toffline\tnone\t-/u);
});

test("device add uses token-free setup unless a pending prefill is explicitly requested", async () => {
  const reply = () => text({ devices: [], setup: "Approve in Frely", setupCommands: [{ label: "macOS", command: "frely link on" }] });
  const normal = await run(["devices", "--add"], reply);
  assert.deepEqual(normal.calls[0], { name: "device", input: { action: "list", addDevice: true } });
  assert.match(normal.out, /Approve in Frely/u);
  assert.match(normal.out, /frely link on/u);
  const optedIn = await run(["devices", "--add", "--prefill"], reply);
  assert.deepEqual(optedIn.calls[0], { name: "device", input: { action: "list", addDevice: true, prefillPairing: true } });
  assert.equal((await run(["devices", "--prefill"], reply)).code, EXIT.cli);
  const legacy = await run(["devices", "--add"], () => text({ devices: [] }), false);
  assert.deepEqual(legacy.calls[0], { name: "device", input: { action: "list" } });
  assert.match(legacy.out, /frely link on/u);
  const legacyPrefill = await run(["devices", "--add", "--prefill"], reply, false);
  assert.equal(legacyPrefill.code, EXIT.tool);
  assert.deepEqual(legacyPrefill.calls, []);

});

test("run sends the command and ends with 2 when the remote command failed", async () => {
  const ok = await run(["run", "box", "--cwd", "app", "--timeout", "20", "--", "echo", "hi"], () => text("", { structuredContent: { stdout: "hi\n", stderr: "", exitCode: 0 } }));
  assert.deepEqual(ok.calls[0], { name: "process", input: { device: "box", action: "run", command: "echo hi", cwd: "app", timeoutMs: 20000 } });
  assert.equal(ok.out, "hi\n");
  assert.equal(ok.code, EXIT.ok);
  const failed = await run(["run", "box", "--", "false"], () => text("", { structuredContent: { stdout: "", stderr: "boom\n", exitCode: 3 } }));
  assert.equal(failed.out, "boom\n");
  assert.equal(failed.code, EXIT.tool);
  assert.equal((await run(["run", "box", "--background", "--", "sleep", "9"], () => text({}))).calls[0]!.input.action, "start");
  assert.deepEqual((await run(["run", "box", "--vault-item", "zen-quant webhook", "--", "./notify.sh"], () => text("", { structuredContent: { stdout: "", stderr: "", exitCode: 0 } }))).calls[0], { name: "process", input: { device: "box", action: "run", command: "./notify.sh", vaultItem: "zen-quant webhook" } });
  assert.equal((await run(["run", "box"], () => text({}))).code, EXIT.cli);
});

test("a device that needs approval ends with 3 and the wait command", async () => {
  const result = await run(["permission", "request", "box", "--resource", "ssh", "--reason", "deploy", "--command", "ssh host true", "--no-wait"], () => text("Approval required", { structuredContent: { status: "pending", device: "box", approveUrl: "https://frely.test/device?g=QWERTY", shortCode: "QWERTY" } }));
  assert.equal(result.code, EXIT.approval);
  assert.match(result.err, /frely device permission wait QWERTY/u);
  assert.match(result.err, /narrowest mode, once/u);
  assert.deepEqual(result.calls[0]!.input, { device: "box", resource: "ssh", reason: "deploy", command: "ssh host true", mode: "once" });
});

test("permission durations: four tiers, narrowest default, long-term mapping by resource", async () => {
  const pending = () => text("Approval required", { structuredContent: { status: "pending", shortCode: "QWERTY" } });
  // No command named: the default suggestion is the 15-minute lease, and no command is sent.
  const lease = await run(["permission", "request", "box", "--resource", "path:~/projects/app", "--reason", "build", "--no-wait"], pending);
  assert.deepEqual(lease.calls[0]!.input, { device: "box", resource: "path:~/projects/app", reason: "build", tool: "files", mode: "lease" });
  assert.match(lease.err, /lease \(15 minutes\)/u);
  for (const mode of ["lease", "window", "week", "authorization"] as const) {
    const result = await run(["permission", "request", "box", "--resource", "ssh", "--reason", "deploy", "--command", "ssh host true", "--mode", mode, "--no-wait"], pending);
    assert.equal(result.calls[0]!.input.mode, mode, mode);
    assert.match(result.err, new RegExp(`Duration mode: ${mode}`, "u"), mode);
  }
  // Long-term: permanent only for a narrow folder (strong factor); anything else maps down to authorization, never up.
  const narrow = await run(["permission", "request", "box", "--resource", "path:/Users/wyatt/projects/app", "--reason", "build", "--mode", "permanent", "--no-wait"], pending);
  assert.equal(narrow.calls[0]!.input.mode, "authorization");
  assert.match(narrow.err, /actual mode: authorization/u);
  assert.match(narrow.err, /owner may choose permanent \(choice D\).*strong factor/u);
  for (const resource of ["ssh", "path:~", "path:/Users/wyatt", "path:/"]) {
    const mapped = await run(["permission", "request", "box", "--resource", resource, "--reason", "x", "--mode", "permanent", "--no-wait"], pending);
    assert.equal(mapped.calls[0]!.input.mode, "authorization", resource);
    assert.match(mapped.err, /Actual mode: authorization/u, resource);
  }
  assert.equal(resolvePermissionMode(undefined, "ssh", "ssh host").mode, "once");
  assert.equal(resolvePermissionMode(undefined, "ssh", undefined).mode, "lease");
  assert.equal(resolvePermissionMode("authorization", "path:/Users/wyatt/projects/app", undefined).mode, "authorization");
  assert.ok(isNarrowFolderResource("path:~/projects/app"));
  assert.ok(!isNarrowFolderResource("path:~/"));
  // once needs a named command; unknown modes are a usage error and never reach the server.
  const noCommand = await run(["permission", "request", "box", "--resource", "ssh", "--reason", "x", "--mode", "once", "--no-wait"], pending);
  assert.equal(noCommand.code, EXIT.cli);
  assert.equal(noCommand.calls.length, 0);
  const bad = await run(["permission", "request", "box", "--resource", "ssh", "--reason", "x", "--mode", "forever", "--no-wait"], pending);
  assert.equal(bad.code, EXIT.cli);
  assert.match(bad.err, /--mode must be once, lease, window, week, authorization, permanent/u);
  assert.equal(bad.calls.length, 0);
});

test("permission request shows the server cap and refusal instead of the requested mode", async () => {
  const capped = await run(["permission", "request", "box", "--resource", "ssh", "--reason", "deploy", "--mode", "authorization", "--no-wait"],
    () => text("Approval required", { structuredContent: { status: "pending", shortCode: "QWERTY", mode: "week" } }));
  assert.equal(capped.code, EXIT.approval);
  assert.match(capped.err, /capped the duration: requested authorization .* actual mode week \(7 days\)/u);
  const refused = await run(["permission", "request", "box", "--resource", "unsandboxed", "--reason", "x", "--mode", "authorization", "--no-wait"],
    () => text("High-risk resources are capped at 7 days.", { isError: true, structuredContent: { status: "error" } }));
  assert.equal(refused.code, EXIT.tool);
  assert.match(refused.out, /capped at 7 days/u);
  assert.match(refused.err, /no duration was granted \(requested mode: authorization/u);
  assert.match(refused.err, /--mode week or narrower/u);
});

test("permission confirm takes every server choice letter and names its duration", async () => {
  assert.deepEqual({ ...PERMISSION_CHOICES }, { A: "once", B: "window", C: "authorization", D: "permanent", E: "lease", F: "week" });
  for (const [choice, mode] of Object.entries(PERMISSION_CHOICES)) {
    const result = await run(["permission", "confirm", "123456", choice], () => text("Approved"));
    assert.equal(result.code, EXIT.ok, choice);
    assert.deepEqual(result.calls[0], { name: "approval", input: { action: "confirm", code: "123456", choice } }, choice);
    assert.match(result.err, new RegExp(`Sent choice ${choice} = ${mode}`, "u"), choice);
  }
  const lower = await run(["permission", "confirm", "123456", "e"], () => text("Approved"));
  assert.deepEqual(lower.calls[0]!.input, { action: "confirm", code: "123456", choice: "E" });
  assert.match(lower.err, /15 minutes/u);
  const permanent = await run(["permission", "confirm", "123456", "D"], () => text("An emailed code cannot grant permanent.", { isError: true }));
  assert.equal(permanent.code, EXIT.tool);
  assert.match(permanent.err, /strong factor/u);
  const bad = await run(["permission", "confirm", "123456", "G"], () => text("Approved"));
  assert.equal(bad.code, EXIT.cli);
  assert.match(bad.err, /A once, E lease 15 minutes, B window 12 hours, F week 7 days, C authorization long-term, D permanent/u);
  assert.equal(bad.calls.length, 0);
});

test("an offline device ends with 5", async () => {
  const result = await run(["read", "laptop:notes.txt"], () => text("Frely device is offline. On that computer, run `frely link on`, then try again.", { isError: true }));
  assert.equal(result.code, EXIT.offline);
  assert.match(result.out, /frely link on/u);
});

test("read, ls and grep address the device by device:path and refuse local paths", async () => {
  const read = await run(["read", "box:src/a.ts", "--lines", "5:9"], () => text("", { structuredContent: { content: "line\n" } }));
  assert.deepEqual(read.calls[0], { name: "read", input: { device: "box", action: "read", path: "src/a.ts", startLine: 5, endLine: 9 } });
  assert.equal(read.out, "line\n");
  assert.deepEqual((await run(["ls", "box"], () => text({}))).calls[0]!.input, { device: "box", action: "roots" });
  assert.deepEqual((await run(["ls", "box:src"], () => text({}))).calls[0]!.input, { device: "box", action: "list", path: "src" });
  assert.deepEqual((await run(["grep", "box:src", "task", "--regex", "--max", "5"], () => text({}))).calls[0]!.input, { device: "box", action: "search", path: "src", query: "task", regex: true, caseSensitive: false, maxResults: 5 });
  assert.equal((await run(["read", "C:\\Users\\a\\x.txt"], () => text({}))).code, EXIT.cli);
  assert.equal((await run(["read", "notes.txt"], () => text({}))).code, EXIT.cli);
});

test("--out writes the output to a file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-out-"));
  const file = join(dir, "big.txt");
  const result = await run(["read", "box:big.log", "--out", file], () => text("", { structuredContent: { content: "x".repeat(5000) } }));
  assert.equal(result.code, EXIT.ok);
  assert.match(result.out, /Wrote 5000 bytes/u);
  assert.equal((await readFile(file, "utf8")).trim().length, 5000);
});

test("edit sends a local file as text, or as base64 when it is binary, and a patch as edits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-edit-"));
  await writeFile(join(dir, "a.txt"), "hello");
  await writeFile(join(dir, "b.bin"), Buffer.from([0xff, 0xfe, 0x00]));
  await writeFile(join(dir, "p.json"), JSON.stringify([{ startLine: 1, endLine: 1, replacement: "z" }]));
  assert.deepEqual((await run(["edit", "box:a.txt", "--from", join(dir, "a.txt"), "--overwrite"], () => text({}))).calls[0]!.input, { device: "box", path: "a.txt", content: "hello", overwrite: true });
  assert.deepEqual((await run(["edit", "box:b.bin", "--from", join(dir, "b.bin")], () => text({}))).calls[0]!.input, { device: "box", path: "b.bin", contentBase64: "//4A", overwrite: false });
  assert.deepEqual((await run(["edit", "box:a.txt", "--patch", join(dir, "p.json")], () => text({}))).calls[0]!.input, { device: "box", path: "a.txt", edits: [{ startLine: 1, endLine: 1, replacement: "z" }] });
  assert.equal((await run(["edit", "box:a.txt"], () => text({}))).code, EXIT.cli);
  assert.equal((await run(["edit", "box:a.txt", "--from", join(dir, "missing")], () => text({}))).code, EXIT.cli);
});

test("call takes a JSON object after --json, and a bare --json asks for the full result", async () => {
  const withInput = await run(["call", "web_fetch", "--json", "{\"url\":\"https://example.test\"}"], () => text("ok"));
  assert.deepEqual(withInput.calls[0], { name: "web_fetch", input: { url: "https://example.test" } });
  const full = await run(["call", "store", "--json"], () => text("ok"));
  assert.deepEqual(full.calls[0]!.input, {});
  assert.match(full.out, /"content"/u);
  assert.equal((await run(["call", "x", "--json", "{nope"], () => text("ok"))).code, EXIT.cli);
});

test("tools prints the server's own instructions first", async () => {
  const result = await run(["tools"], () => text({}));
  assert.ok(result.out.startsWith("Call device action=list first."));
  assert.match(result.out, /read \[read\]/u);
});

test("waiting for a permission: approved is 0, denied 2, expired or out of time 3", async () => {
  const statuses = (...list: string[]) => { let i = 0; return { call: async () => text("", { structuredContent: { status: list[Math.min(i++, list.length - 1)], mode: "once" } }) }; };
  const io = () => { const output = { out: "", err: "" }; return { output, io: { out: (value: string) => { output.out += value; }, err: (value: string) => { output.err += value; } } }; };
  const fast = { intervalMs: 1, sleep: async () => undefined };
  const approved = io();
  assert.equal(await waitForPermission(statuses("pending", "pending", "approved"), { code: "ABCDEFGH" }, 60_000, approved.io, fast), EXIT.ok);
  assert.match(approved.output.out, /Approved \(once — this command only\)/u);
  assert.equal(await waitForPermission(statuses("denied"), { code: "ABCDEFGH" }, 60_000, io().io, fast), EXIT.tool);
  assert.equal(await waitForPermission(statuses("expired"), { code: "ABCDEFGH" }, 60_000, io().io, fast), EXIT.approval);
  const used = io();
  assert.equal(await waitForPermission(statuses("used"), { code: "CDEFGHJK" }, 60_000, used.io, fast), EXIT.tool);
  assert.match(used.output.err, /already used/u);
  let now = 0;
  assert.equal(await waitForPermission(statuses("pending"), { code: "ABCDEFGH" }, 10, io().io, { intervalMs: 5, now: () => (now += 6), sleep: async () => undefined }), EXIT.approval);
});

test("permission wait asks the server to hold the call and takes only an approval code", async () => {
  const byCode = await run(["permission", "wait", "abcd-efgh"], () => text("", { structuredContent: { status: "approved" } }));
  assert.deepEqual(byCode.calls[0]!.input, { action: "status", code: "ABCDEFGH", wait: true });
  assert.equal(byCode.code, EXIT.ok);
  assert.equal((await run(["permission", "wait", "cloud_confirm_0123"], () => text({}))).code, EXIT.cli);
});

test("permission wait --then runs the original command once approved", async () => {
  const result = await run(["permission", "wait", "abcdefgh", "--then", "exit 7"], () => text("", { structuredContent: { status: "approved", mode: "once" } }));
  assert.equal(result.calls[0]!.input.code, "ABCDEFGH");
  assert.equal(result.code, 7);
  assert.equal((await run(["permission", "wait", "not valid!"], () => text({}))).code, EXIT.cli);
});

import { mkdir, stat } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { Workspace } from "../runtime/workspace.js";
import { createHash } from "node:crypto";
import { useTransferIo } from "./commands.js";
import { prepareLocalUpload } from "../local-transfer.js";

const PRESIGNED = "https://storage.example/obj?X-Amz-Signature=SECRET";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const execFile = promisify(execFileCallback);
const view = { id: "tr_1", name: "pic.png", bytes: 5, expiresAt: "2026-12-01T00:00:00Z", visibility: "self", url: "https://frely.cloud/f/abc123" };

test("put uploads a local file, completes it and prints the short link without the presigned address", async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-put-"));
  await writeFile(join(dir, "pic.png"), "hello");
  const uploads: Array<{ url: string; headers?: Record<string, string> }> = [];
  const restore = useTransferIo({ prepare: async (path) => ({ ...(await prepareLocalUpload(path)), send: async (target) => { uploads.push(target); } }) });
  try {
    const reply = (name: string, input: Record<string, unknown>) => input.action === "upload_link" ? text({ id: "tr_1", upload: { url: PRESIGNED, method: "PUT", headers: { "content-type": "image/png" } } }) : text(view);
    const result = await run(["put", join(dir, "pic.png")], reply);
    assert.equal(result.code, EXIT.ok);
    assert.equal(result.out.split("\n")[0], "https://frely.cloud/f/abc123");
    assert.ok(!result.out.includes("SECRET") && !result.err.includes("SECRET"));
    assert.deepEqual(result.calls.map((call) => call.input.action), ["upload_link", "complete"]);
    assert.deepEqual(result.calls[0]!.input, { action: "upload_link", name: "pic.png", bytes: 5, sha256: sha("hello") });
    assert.equal(uploads[0]!.url, PRESIGNED);
    const json = await run(["put", join(dir, "pic.png"), "--json"], reply);
    assert.deepEqual(JSON.parse(json.out), { url: view.url, id: "tr_1", name: "pic.png", bytes: 5, expiresAt: view.expiresAt, visibility: "self" });
    assert.ok(!json.out.includes("SECRET"));
  } finally { restore(); }
});


test("put creates one private gallery for multiple local files in argument order", async () => {
  const sent: string[] = [];
  const restore = useTransferIo({ prepare: async (path) => ({ name: path, bytes: 5, sha256: sha("hello"), send: async () => { sent.push(path); } }) });
  try {
    const gallery = { url: "https://frely.cloud/f/gallery", code: "gallery", count: 2, expiresAt: view.expiresAt };
    const reply = (_name: string, input: Record<string, unknown>) => {
      if (input.action === "upload_link") return text({ id: "tr_" + input.name, upload: { url: PRESIGNED } });
      if (input.action === "complete") return text({ ...view, id: input.id });
      return text(gallery);
    };
    const result = await run(["put", "a.png", "b.png", "--json"], reply);
    assert.equal(result.code, EXIT.ok);
    assert.deepEqual(JSON.parse(result.out), gallery);
    assert.deepEqual(sent, ["a.png", "b.png"]);
    assert.deepEqual(result.calls.map(({ input }) => input.action), ["upload_link", "complete", "upload_link", "complete", "create_collection"]);
    assert.deepEqual(result.calls.at(-1)!.input.ids, ["tr_a.png", "tr_b.png"]);
    assert.doesNotMatch(result.out, /SECRET/u);
  } finally { restore(); }
});

test("put accepts multiple paths on one remote device as one relay action", async () => {
  const result = await run(["put", "mbp:a.png", "mbp:b.png"], () => text({ url: "https://frely.cloud/f/gallery", code: "gallery", count: 2 }));
  assert.equal(result.code, EXIT.ok);
  assert.equal(result.out.split("\n")[0], "https://frely.cloud/f/gallery");
  assert.deepEqual(result.calls.map(({ input }) => input), [{ action: "put_collection", device: "mbp", paths: ["a.png", "b.png"] }]);
});

test("put rejects repeated or oversized collections before transfer", async () => {
  assert.equal((await run(["put", "same.png", "same.png"], () => text(view))).code, EXIT.cli);
  assert.equal((await run(["put", ...Array.from({length: 21}, (_, index) => "pic-" + index)], () => text(view))).code, EXIT.cli);
});

test("put drops just newly staged transfers if a later upload fails", async () => {
  const restore = useTransferIo({ prepare: async (path) => ({ name: path, bytes: 5, sha256: sha("hello"), send: async () => {
    if (path === "b.png") throw new Error("Write failed: " + PRESIGNED);
  } }) });
  try {
    const result = await run(["put", "a.png", "b.png"], (_name, input) => input.action === "upload_link"
      ? text({ id: "tr_" + input.name, upload: { url: PRESIGNED } })
      : text({ ...view, id: input.id }));
    assert.equal(result.code, EXIT.tool);
    assert.deepEqual(result.calls.filter(({input}) => input.action === "delete").map(({input}) => input.id), ["tr_a.png", "tr_b.png"]);
    assert.ok(!result.calls.some(({input}) => input.action === "create_collection"));
    assert.doesNotMatch(result.err, /SECRET/u);
  } finally { restore(); }
});

test("drop asks for a drop code, returns the script in --json and refuses unsafe file hints", async () => {
  const claimUrl = "https://frely.test/api/drop/abc";
  const reply = () => text({ code: "abc", expiresAt: "2026-12-01T00:00:00Z", claimUrl, completeUrl: `${claimUrl}/complete` });
  assert.deepEqual(controllerArguments("file", ["drop", "report.csv"]), ["drop", "report.csv"]);
  const shown = await run(["drop", "report.csv"], reply);
  assert.deepEqual(shown.calls[0]!.input, { action: "drop_link" });
  assert.match(shown.out, /f='report\.csv'/u);
  assert.match(shown.out, /When it finishes, the file shows in: frely file list/u);
  assert.equal(JSON.parse((await run(["drop", "--json"], reply)).out).script.includes(claimUrl), true);
  const unsafe = await run(["drop", 'bad"name'], reply);
  assert.equal(unsafe.code, EXIT.cli);
  assert.equal(unsafe.calls.length, 0);
});

test("drop --shell powershell prints a PowerShell script, accepts Windows paths and refuses other shells", async () => {
  const claimUrl = "https://frely.test/api/drop/abc";
  const reply = () => text({ code: "abc", expiresAt: "2026-12-01T00:00:00Z", claimUrl, completeUrl: `${claimUrl}/complete` });
  const shown = await run(["drop", "C:\\Users\\o'brien\\report.csv", "--shell", "powershell"], reply);
  assert.match(shown.out, /\$f='C:\\Users\\o''brien\\report\.csv'/u);
  assert.match(shown.out, /Get-FileHash/u);
  assert.match(shown.out, /curl\.exe -fsS -T/u);
  assert.ok(shown.out.includes(`'${claimUrl}?format=url'`));
  assert.ok(shown.out.includes(`'${claimUrl}/complete'`));
  assert.ok(!shown.out.includes("sha256sum"));
  const json = JSON.parse((await run(["drop", "--shell", "powershell", "--json"], reply)).out);
  assert.match(json.script, /\$f='FILE'/u);
  const sh = await run(["drop", "C:\\x.csv"], reply);
  assert.equal(sh.code, EXIT.cli);
  const bad = await run(["drop", "--shell", "cmd"], reply);
  assert.equal(bad.code, EXIT.cli);
  assert.match(bad.err, /--shell must be sh or powershell/u);
  assert.equal(bad.calls.length, 0);
  const control = await run(["drop", "a\nb", "--shell", "powershell"], reply);
  assert.equal(control.code, EXIT.cli);
});

// The snippet is POSIX sh for the other machine; Windows runners have no sh on PATH.
test("drop prints a runnable script and refuses unsafe file hints", { skip: process.platform === "win32" }, async () => {
  const claimUrl = "https://frely.test/api/drop/abc";
  const completeUrl = `${claimUrl}/complete`;
  const reply = () => text({ code: "abc", expiresAt: "2026-12-01T00:00:00Z", claimUrl, completeUrl });
  const dir = await mkdtemp(join(tmpdir(), "frely-drop-"));
  const file = join(dir, "hello world.txt");
  await writeFile(file, "hello");
  const log = join(dir, "calls");
  const curl = join(dir, "curl");
  await writeFile(curl, "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$CURL_LOG\"\ncase \"$*\" in *'/complete'*) ;; *'format=url'*) printf '%s\\n' 'https://upload.test/object' ;; esac\n");
  await chmod(curl, 0o755);
  const result = await run(["drop", file], reply);
  assert.deepEqual(result.calls[0]!.input, { action: "drop_link" });
  const script = result.out.slice(result.out.indexOf("\n") + 1).split("\nWhen it finishes")[0]!.trim();
  await execFile("sh", ["-c", script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CURL_LOG: log } });
  const calls = (await readFile(log, "utf8")).trim().split("\n");
  assert.equal(calls.length, 3);
  assert.match(calls[0]!, /POST.*format=url/u);
  assert.match(calls[0]!, /hello world\.txt/u);
  assert.match(calls[1]!, /-T.*hello world\.txt.*https:\/\/upload\.test\/object/u);
  assert.match(calls[2]!, /POST.*\/complete/u);
  assert.match(result.out, /When it finishes, the file shows in: frely file list/u);
  const json = await run(["drop", "FILE", "--json"], reply);
  assert.equal(JSON.parse(json.out).script.includes(claimUrl), true);
  const unsafe = await run(["drop", 'bad"name'], reply);
  assert.equal(unsafe.code, EXIT.cli);
  assert.match(unsafe.err, /cannot contain/u);
  assert.equal(unsafe.calls.length, 0);
  const defaultScript = (await run(["drop"], reply)).out.split("\nWhen it finishes")[0]!.split("\n").slice(1).join("\n").trim();
  const quotedFile = join(dir, 'a"b.txt');
  await writeFile(quotedFile, "hello");
  const quotedScript = defaultScript.replace(/^f='FILE'/u, `f='${quotedFile.replace(/'/gu, "'\\''")}'`);
  const unsafeLog = join(dir, "unsafe-calls");
  let quotedError: { stderr?: string } | undefined;
  try { await execFile("sh", ["-c", quotedScript], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CURL_LOG: unsafeLog } }); }
  catch (error) { quotedError = error as { stderr?: string }; }
  assert.match(String(quotedError?.stderr), /Rename the file/u);
  await assert.rejects(() => readFile(unsafeLog, "utf8"));
  const missingScript = defaultScript.replace(/^f='FILE'/u, `f='${join(dir, "missing.txt")}'`);
  const missingLog = join(dir, "missing-calls");
  await assert.rejects(() => execFile("sh", ["-c", missingScript], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CURL_LOG: missingLog } }));
  await assert.rejects(() => readFile(missingLog, "utf8"));
});

test("put of device:path asks the relay to pull the file, and a missing local file is a usage error", async () => {
  const sent = await run(["put", "box:out/a.png"], () => text(view));
  assert.deepEqual(sent.calls[0]!.input, { action: "put", device: "box", path: "out/a.png" });
  assert.match(sent.out, /^https:\/\/frely\.cloud\/f\/abc123/u);
  const missing = await run(["put", "/nonexistent/file.bin"], () => text(view));
  assert.equal(missing.code, EXIT.cli);
  assert.equal(missing.calls.length, 0);
  assert.equal((await run(["put"], () => text({}))).code, EXIT.cli);
});

test("get downloads with the checked size and sha256, and refuses to overwrite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "frely-get-"));
  const seen: Array<{ url: string; expected: { bytes: number; sha256: string }; overwrite: boolean }> = [];
  const restore = useTransferIo({ download: async (path, target, expected, overwrite) => {
    seen.push({ url: target.url, expected, overwrite });
    await mkdir(dirname(path), { recursive: true });
    const workspace = await Workspace.open(dirname(path));
    await workspace.writeStream(basename(path), (async function* () { yield Buffer.from("hello"); })(), overwrite, expected);
  } });
  try {
    const reply = () => text({ ...view, sha256: sha("hello"), download: { url: PRESIGNED } });
    const destination = join(dir, "sub", "out.png");
    const first = await run(["get", "tr_1", destination], reply);
    assert.equal(first.code, EXIT.ok);
    assert.equal(await readFile(destination, "utf8"), "hello");
    assert.ok(!first.out.includes("SECRET"));
    assert.deepEqual(seen[0], { url: PRESIGNED, expected: { bytes: 5, sha256: sha("hello") }, overwrite: false });
    const again = await run(["get", "tr_1", destination], reply);
    assert.equal(again.code, EXIT.cli);
    assert.match(again.err, /--overwrite/u);
    assert.equal(seen.length, 1);
    assert.equal((await run(["get", "tr_1", destination, "--overwrite"], reply)).code, EXIT.ok);
    assert.equal(seen[1]!.overwrite, true);
    await mkdir(join(dir, "x"), { recursive: true });
    assert.ok((await stat(join(dir, "x"))).isDirectory());
  } finally { restore(); }
});

test("get to a device uses transfer receive", async () => {
  const result = await run(["get", "tr_1", "box:in/a.png", "--overwrite"], () => text({ ok: true }));
  assert.deepEqual(result.calls[0]!.input, { action: "get", id: "tr_1", device: "box", path: "in/a.png", overwrite: true });
  assert.equal(result.code, EXIT.ok);
});

test("files lists, deletes and validates the share scope", async () => {
  const listed = await run(["files"], () => text({ transfers: [view] }));
  assert.match(listed.out, /ID\tNAME\tSIZE\tVISIBILITY\tEXPIRES\tURL/u);
  assert.match(listed.out, /tr_1\tpic\.png\t5 B\tself\t2026-12-01T00:00:00Z\thttps:\/\/frely\.cloud\/f\/abc123/u);
  assert.deepEqual((await run(["files", "rm", "tr_1"], () => text({}))).calls[0]!.input, { action: "delete", id: "tr_1" });
  assert.deepEqual((await run(["files", "share", "tr_1", "--scope", "team"], () => text({}))).calls[0]!.input, { action: "share", id: "tr_1", scope: "team" });
  for (const bad of [["files", "share", "tr_1"], ["files", "share", "tr_1", "--scope", "public"], ["files", "rm"], ["files", "bogus"]]) {
    const result = await run(bad, () => text({}));
    assert.equal(result.code, EXIT.cli, bad.join(" "));
    assert.equal(result.calls.length, 0);
  }
});
