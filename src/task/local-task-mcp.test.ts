import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOSTED_INSTANCE, trustAnchor } from "../instance.js";
import { setObserveIdentity } from "../trust/observe.js";
import { APPROVAL_DOMAIN, TRUST_DOMAIN, pinTrustChain, trustDirectory, trustRecordHash, type ApprovalPayload, type TrustRecord } from "../trust/record.js";
import { challengeFor, type Signer, type WebAuthnSignature } from "../trust/webauthn.js";
import { buildDefinition, buildSchedule, getDefinition, saveDefinition, tasksDir } from "./definition.js";
import { setLocalUserWritableRootsForTests } from "./local-user.js";
import {
  applyLocalTaskApproval, localTaskApprovalBinding, prepareLocalTaskApproval, runLocalTask, type LocalTaskMcpDeps,
} from "./local-task-mcp.js";
import type { ManagerDeps } from "./manager.js";

const ORIGIN = "https://approve.frely.cloud";
const b64 = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest();
const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
const signer: Signer = { id: "pk_1", kind: "webauthn", credId: b64("cred-1"), alg: -7, spki: b64(pair.publicKey.export({ type: "spki", format: "der" })) };
const record: TrustRecord = { typ: TRUST_DOMAIN, user: "usr_1", seq: 1, prev: null, rpId: "frely.cloud", approvalOrigins: [ORIGIN], signers: [signer] };
const DEVICE = "drd_" + "b".repeat(32);

const assertion = (domain: string, payload: unknown): WebAuthnSignature => {
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challengeFor(domain, payload), origin: ORIGIN }));
  const authData = Buffer.concat([sha("frely.cloud"), Buffer.from([0x05]), Buffer.alloc(4)]);
  return { kind: "webauthn", credId: signer.credId, authData: b64(authData), clientData: b64(clientData), signature: b64(sign("sha256", Buffer.concat([authData, sha(clientData)]), pair.privateKey)) };
};

let approvalSeq = 0;
/** A passkey approval as the relay would carry it after the owner signed on the web. */
function approval(input: { name: string; mode: "root" | "local-user"; revoke?: boolean; hash: string | null }, over: Partial<ApprovalPayload> = {}, cmdHash?: string) {
  const now = Date.now();
  const payload: ApprovalPayload = {
    typ: APPROVAL_DOMAIN, id: `ltask_${++approvalSeq}`, user: "usr_1", trust: trustRecordHash(record), trustSeq: 1,
    device: DEVICE, deviceKey: "thumb", authz: null,
    grant: { kind: "local_task", resource: input.name, mode: "once" },
    bind: { tool: "local_task_approve_apply", cmdHash: cmdHash ?? localTaskApprovalBinding({ name: input.name, mode: input.mode, revoke: input.revoke === true, hash: input.hash }) },
    iat: new Date(now).toISOString(), nbf: new Date(now).toISOString(), exp: new Date(now + 600_000).toISOString(), ...over,
  };
  return { payload, sig: assertion(APPROVAL_DOMAIN, payload) };
}

async function withHome(work: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "frely-local-task-mcp-"));
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(root, "config");
  setLocalUserWritableRootsForTests([]);
  try {
    setObserveIdentity({ device: DEVICE, deviceKey: "thumb", relayUrl: "https://r.test", userId: "usr_1" });
    await pinTrustChain([{ record, sig: assertion(TRUST_DOMAIN, record) }], "usr_1", trustDirectory({ relayUrl: "https://r.test", userId: "usr_1" }), trustAnchor(HOSTED_INSTANCE));
    await work(root);
  } finally {
    setLocalUserWritableRootsForTests(undefined);
    if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved;
    await rm(root, { recursive: true, force: true });
  }
}

/** A fake privileged step: records the shell and, for approve, drops the pinned file where isRootApproved looks. */
function fakePrivileged(rootDir: string) {
  const calls: string[] = [];
  const privileged = async (shell: string): Promise<void> => {
    calls.push(shell);
    const match = /NEW='([^']+)'/u.exec(shell);
    if (match) { await mkdir(rootDir, { recursive: true }); await writeFile(match[1]!, "#!/bin/sh\n"); }
    const revoke = /for OLD in '([^']+)'/u.exec(shell);
    if (!match && revoke) await rm(revoke[1]!.replace(/-$/u, "") + "-x.sh", { force: true }).catch(() => undefined);
  };
  return { calls, privileged };
}

/** Root/local-user tasks and the sandbox are macOS/Linux only, like the tasks themselves. */
const unsupported = process.platform === "win32" && "local tasks need the Unix sandbox; root/local-user are macOS/Linux only.";

const deps = (root: string, extra: Partial<LocalTaskMcpDeps> = {}): LocalTaskMcpDeps => ({
  platform: "darwin", uid: 501, rootDir: join(root, "root-tasks"), ...extra,
});

test("list, show, add, schedule and start work through the agent tool; approve and revoke are refused there", { skip: unsupported }, async () => {
  await withHome(async (root) => {
    const spawned: string[] = [];
    const manager: ManagerDeps = { spawnWorker: (runId) => { spawned.push(runId); } };
    const added = await runLocalTask({ action: "add", name: "daily", command: "echo hi", cwd: root, cron: "30 9 * * *", timezone: "Asia/Shanghai", description: "Daily" }, deps(root, { manager }));
    assert.equal(added.status, "added");
    assert.equal(added.approvalRequired, null);
    const task = added.task as Record<string, unknown>;
    assert.deepEqual([task.name, task.mode, task.cron, task.timezone, task.enabled, task.approved], ["daily", "cron", "30 9 * * *", "Asia/Shanghai", true, null]);
    assert.equal((task.hash as string).length, 64);
    assert.ok(task.nextRunAt);

    const listed = await runLocalTask({ action: "list" }, deps(root));
    assert.equal((listed.tasks as unknown[]).length, 1);
    await assert.rejects(() => runLocalTask({ action: "add", name: "daily", command: "echo again", cwd: root }, deps(root)), /replace=true/u);

    const paused = await runLocalTask({ action: "schedule", name: "daily", enabled: false }, deps(root));
    assert.equal((paused.task as Record<string, unknown>).enabled, false);
    const rescheduled = await runLocalTask({ action: "schedule", name: "daily", cron: "0 8 * * *", timezone: "UTC", catchUp: "skip", enabled: true }, deps(root));
    const after = rescheduled.task as Record<string, unknown>;
    assert.deepEqual([after.cron, after.timezone, after.catchUp, after.enabled], ["0 8 * * *", "UTC", "skip", true]);

    const started = await runLocalTask({ action: "start", name: "daily" }, deps(root, { manager }));
    assert.equal(started.status, "started");
    assert.equal(spawned.length, 1);
    const shown = await runLocalTask({ action: "show", name: "daily" }, deps(root));
    assert.equal(((shown.task as Record<string, unknown>).runs as unknown[]).length, 1);

    // The agent tool can never approve, whatever it passes.
    for (const action of ["approve", "revoke"]) {
      await assert.rejects(() => runLocalTask({ action, name: "daily", mode: "root", approval: approval({ name: "daily", mode: "root", hash: task.hash as string }) }, deps(root)), /relay approval flow/u);
    }
    const removed = await runLocalTask({ action: "remove", name: "daily" }, deps(root));
    assert.equal(removed.status, "removed");
    assert.equal(await getDefinition("daily"), undefined);
  });
});

test("an unapproved root task cannot be started; a signed approval pins it, and a replay is refused", { skip: unsupported }, async () => {
  await withHome(async (root) => {
    const fake = fakePrivileged(join(root, "root-tasks"));
    const d = deps(root, { privileged: fake.privileged });
    const added = await runLocalTask({ action: "add", name: "cleanup", command: "rm -rf /tmp/x", cwd: root, root: true }, d);
    assert.equal(added.approvalRequired, "root");
    assert.equal((added.task as Record<string, unknown>).approved, false);
    await assert.rejects(() => runLocalTask({ action: "start", name: "cleanup" }, d), /not approved/u);
    assert.equal(fake.calls.length, 0);

    const prepared = await prepareLocalTaskApproval({ name: "cleanup", mode: "root" }, d);
    assert.equal(prepared.command, "rm -rf /tmp/x");
    assert.equal(prepared.alreadyApproved, false);
    assert.ok((prepared.warnings as string[]).some((warning) => warning.includes("NOT protected")));
    // Prepare is read-only: no definition change, no privileged step.
    assert.equal(fake.calls.length, 0);
    assert.equal((await getDefinition("cleanup"))!.hash, prepared.hash);

    const signed = approval({ name: "cleanup", mode: "root", hash: prepared.hash as string });
    const applied = await applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: prepared.hash, approval: signed }, d);
    assert.deepEqual([applied.status, applied.name, applied.mode], ["approved", "cleanup", "root"]);
    assert.equal(fake.calls.length, 1);
    assert.ok(fake.calls[0]!.includes("sudoers") || fake.calls[0]!.includes("/etc/sudoers.d/frely-task-cleanup"));
    const shown = await runLocalTask({ action: "show", name: "cleanup" }, d);
    assert.equal((shown.task as Record<string, unknown>).approved, true);

    // The same approval cannot be spent twice.
    await assert.rejects(() => applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: prepared.hash, approval: signed }, d), /already used/u);
    assert.equal(fake.calls.length, 1);
  });
});

test("apply without a signature, with the wrong grant, wrong binding or a changed hash never runs the privileged step", { skip: unsupported }, async () => {
  await withHome(async (root) => {
    const fake = fakePrivileged(join(root, "root-tasks"));
    const d = deps(root, { privileged: fake.privileged });
    await runLocalTask({ action: "add", name: "cleanup", command: "echo root", cwd: root, root: true }, d);
    const definition = (await getDefinition("cleanup"))!;

    await assert.rejects(() => applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: definition.hash }, d), /No signed approval/u);
    const wrongGrant = approval({ name: "cleanup", mode: "root", hash: definition.hash }, { grant: { kind: "secret_drop", mode: "once" } });
    await assert.rejects(() => applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: definition.hash, approval: wrongGrant }, d), /not for a local task/u);
    const wrongBind = approval({ name: "cleanup", mode: "root", hash: definition.hash }, {}, "0".repeat(64));
    await assert.rejects(() => applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: definition.hash, approval: wrongBind }, d), /different task, mode or version/u);
    const wrongTool = approval({ name: "cleanup", mode: "root", hash: definition.hash }, { bind: { tool: "secret_drop_apply", cmdHash: localTaskApprovalBinding({ name: "cleanup", mode: "root", revoke: false, hash: definition.hash }) } });
    await assert.rejects(() => applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: definition.hash, approval: wrongTool }, d), /different task, mode or version/u);
    // Signed for the old version, then the task changed: the hash check refuses.
    const stale = approval({ name: "cleanup", mode: "root", hash: definition.hash });
    await runLocalTask({ action: "add", name: "cleanup", command: "echo changed", cwd: root, root: true, replace: true }, d);
    await assert.rejects(() => applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: definition.hash, approval: stale }, d), /changed since the owner approved/u);
    // Mode mismatch: a plain task cannot be root-approved.
    await runLocalTask({ action: "add", name: "plain", command: "echo hi", cwd: root }, d);
    const plain = (await getDefinition("plain"))!;
    await assert.rejects(() => prepareLocalTaskApproval({ name: "plain", mode: "root" }, d), /not a root task/u);
    await assert.rejects(() => applyLocalTaskApproval({ name: "plain", mode: "root", hash: plain.hash, approval: approval({ name: "plain", mode: "root", hash: plain.hash }) }, d), /not a root task/u);
    assert.equal(fake.calls.length, 0);
  });
});

test("local-user approval records the key and pins; changing the schedule drops it; revoke clears it", { skip: unsupported }, async () => {
  await withHome(async (root) => {
    const d = deps(root);
    await writeFile(join(root, "job.sh"), "echo job\n");
    const added = await runLocalTask({ action: "add", name: "job", command: "./job.sh", cwd: root, cron: "15 7 * * *", timezone: "UTC", localUser: true }, d);
    assert.equal(added.approvalRequired, "local-user");
    assert.equal((added.task as Record<string, unknown>).approved, false);
    await assert.rejects(() => runLocalTask({ action: "start", name: "job" }, d), /only from its approved local cron schedule/u);

    const prepared = await prepareLocalTaskApproval({ name: "job", mode: "local-user" }, d);
    assert.equal((prepared.pinnedFiles as string[]).length, 1); assert.ok((prepared.pinnedFiles as string[])[0]!.endsWith("/job.sh"));
    assert.equal((prepared.schedule as Record<string, unknown>).cron, "15 7 * * *");
    const applied = await applyLocalTaskApproval(
      { name: "job", mode: "local-user", hash: prepared.hash, approval: approval({ name: "job", mode: "local-user", hash: prepared.hash as string }) }, d);
    assert.equal(applied.status, "approved");
    assert.ok((await getDefinition("job"))!.localUserApproval);
    assert.equal(((await runLocalTask({ action: "show", name: "job" }, d)).task as Record<string, unknown>).approved, true);

    // Pausing keeps the approval; a new cron drops it.
    await runLocalTask({ action: "schedule", name: "job", enabled: false }, d);
    assert.ok((await getDefinition("job"))!.localUserApproval);
    await runLocalTask({ action: "schedule", name: "job", cron: "45 7 * * *", timezone: "UTC" }, d);
    assert.equal((await getDefinition("job"))!.localUserApproval, undefined);

    const current = (await getDefinition("job"))!;
    const revoked = await applyLocalTaskApproval(
      { name: "job", mode: "local-user", revoke: true, hash: current.hash, approval: approval({ name: "job", mode: "local-user", revoke: true, hash: current.hash }) }, d);
    assert.equal(revoked.status, "revoked");
  });
});

test("root revoke works after the task is removed, and prepare reports the remaining pin", { skip: unsupported }, async () => {
  await withHome(async (root) => {
    const rootDir = join(root, "root-tasks");
    const fake = fakePrivileged(rootDir);
    const d = deps(root, { privileged: fake.privileged });
    await runLocalTask({ action: "add", name: "cleanup", command: "echo root", cwd: root, root: true }, d);
    const definition = (await getDefinition("cleanup"))!;
    await applyLocalTaskApproval({ name: "cleanup", mode: "root", hash: definition.hash, approval: approval({ name: "cleanup", mode: "root", hash: definition.hash }) }, d);
    await runLocalTask({ action: "remove", name: "cleanup" }, d);

    const prepared = await prepareLocalTaskApproval({ name: "cleanup", mode: "root", revoke: true }, d);
    assert.deepEqual([prepared.hash, prepared.command, prepared.alreadyApproved], [null, null, true]);
    const applied = await applyLocalTaskApproval(
      { name: "cleanup", mode: "root", revoke: true, hash: null, approval: approval({ name: "cleanup", mode: "root", revoke: true, hash: null }) }, d);
    assert.deepEqual([applied.status, applied.hash], ["revoked", null]);
    assert.equal(fake.calls.length, 2);
    assert.ok(fake.calls[1]!.includes("rm -f '/etc/sudoers.d/frely-task-cleanup'"));
    // The spent approval is on disk, so a restart cannot replay it.
    const spent = JSON.parse(await readFile(join(tasksDir(), "local-task-approvals.json"), "utf8")) as Record<string, string>;
    assert.equal(Object.keys(spent).length, 2);
  });
});

test("prepare refuses a local-user task in a sandbox-writable folder, like the terminal", { skip: unsupported }, async () => {
  await withHome(async (root) => {
    setLocalUserWritableRootsForTests([root]);
    const definition = { ...buildDefinition({ name: "job", command: "echo job", cwd: root, localUser: true }), schedule: buildSchedule("15 7 * * *", "UTC") };
    await saveDefinition(definition);
    await assert.rejects(() => prepareLocalTaskApproval({ name: "job", mode: "local-user" }, deps(root)), /sandboxed FrelyMCP commands can write/u);
    await assert.rejects(
      () => applyLocalTaskApproval({ name: "job", mode: "local-user", hash: definition.hash, approval: approval({ name: "job", mode: "local-user", hash: definition.hash }) }, deps(root)),
      /sandboxed FrelyMCP commands can write/u);
    assert.equal((await getDefinition("job"))!.localUserApproval, undefined);
  });
});
