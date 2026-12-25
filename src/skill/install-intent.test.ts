import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CloudToolError, installCloudItem, type CloudToolCaller } from "./cloud-item.js";
import {
  claimInstallIntent, compareSemver, formatIntentClaim, formatIntentError, formatVersionNotOwned,
  intentAction, intentFailureReason, lineCoverage, parseIntentClaim, pickAutoUpdateTarget,
  reportInstallIntent, resolveIntentCode, versionLineOf, versionNotOwnedOf, waitForIntentPayment,
} from "./install-intent.js";
import { syncSkillSubscriptions, subscriptionSyncNotice } from "./subscription-sync.js";

test("--intent parses from the flag or FRELY_INSTALL_INTENT, and rejects a mangled code with a reason", () => {
  assert.equal(resolveIntentCode("abcDEF123_-xyz", {}), "abcDEF123_-xyz");
  assert.equal(resolveIntentCode(undefined, { FRELY_INSTALL_INTENT: "env-code-1234" }), "env-code-1234");
  assert.equal(resolveIntentCode("flag-code-123", { FRELY_INSTALL_INTENT: "env-code-1234" }), "flag-code-123");
  assert.equal(resolveIntentCode(undefined, {}), undefined);
  assert.equal(resolveIntentCode(undefined, { FRELY_INSTALL_INTENT: "  " }), undefined);
  for (const bad of ["short", "has space in it ok", "code/with/slash-1", "x".repeat(129)]) {
    assert.throws(() => resolveIntentCode(bad, {}), /reason: intent_code_invalid/u, bad);
  }
});

test("a claim answer is read tolerantly and names the bound account and line", () => {
  const claim = parseIntentClaim({
    status: "payment_pending",
    product: { ref: "wyatt/frely-wechat", id: "skill_0123456789abcdef01234567", name: "WeChat container" },
    versionLine: "1.0", account: { email: "buyer@example.com" }, checkoutUrl: "https://frely.cloud/pay/1",
  });
  assert.equal(claim.productRef, "wyatt/frely-wechat");
  assert.equal(claim.line, "1.0");
  assert.equal(claim.accountEmail, "buyer@example.com");
  assert.equal(claim.payUrl, "https://frely.cloud/pay/1");
  const shown = formatIntentClaim(claim, "wyatt/frely-wechat");
  assert.match(shown, /version line 1\.0 \(>=1\.0\.0 <1\.1\.0/u);
  assert.match(shown, /Bound account: buyer@example\.com/u);
  assert.equal(lineCoverage("2.3"), ">=2.3.0 <2.4.0");
});

test("claim sends the code and device identity; report is best-effort", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const call: CloudToolCaller = async (name, input) => {
    calls.push([name, input]);
    return { status: "paid", productRef: "ada/review", line: "1.0", accountEmail: "a@example.com", nextStep: "install" };
  };
  const claim = await claimInstallIntent(call, { code: "code-12345678", deviceId: "frd_local_0123456789abcdef0123456789abcdef", deviceName: "mbp" });
  assert.deepEqual(calls[0], ["install_intents.claim", { token: "code-12345678", deviceId: "frd_local_0123456789abcdef0123456789abcdef", deviceName: "mbp" }]);
  assert.equal(intentAction(claim), "install");
  assert.equal(await reportInstallIntent(call, { code: "code-12345678", status: "failed", reason: "preflight_not_ready" }), true);
  assert.deepEqual(calls[1], ["install_intents.report", { token: "code-12345678", outcome: "failed", reason: "preflight_not_ready" }]);
  const down: CloudToolCaller = async () => { throw new Error("offline"); };
  assert.equal(await reportInstallIntent(down, { code: "code-12345678", status: "installed" }), false);
});

test("the next action follows nextStep, then the status; owned lines skip payment", () => {
  assert.equal(intentAction({ status: "payment_pending" }), "pay");
  assert.equal(intentAction({ status: "authenticated" }), "pay");
  assert.equal(intentAction({ status: "authenticated", owned: true }), "install");
  assert.equal(intentAction({ status: "paid" }), "install");
  assert.equal(intentAction({ status: "installing" }), "install");
  assert.equal(intentAction({ status: "installed" }), "done");
  assert.equal(intentAction({ status: "failed", reason: "preflight_not_ready" }), "retry_install");
  assert.equal(intentAction({ status: "created", nextStep: "install" }), "install");
  assert.equal(intentAction({ status: "paid", nextStep: "pay" }), "pay");
});

test("waiting for payment re-claims until paid, and times out without installing", async () => {
  const answers = [{ status: "payment_pending" }, { status: "payment_pending" }, { status: "paid" }];
  let clock = 0;
  const done = await waitForIntentPayment(async () => parseIntentClaim(answers.shift()!), {
    timeoutMs: 60_000, pollMs: 5_000, sleep: async (ms) => { clock += ms; }, now: () => clock,
  });
  assert.equal(done?.status, "paid");
  clock = 0;
  const timedOut = await waitForIntentPayment(async () => parseIntentClaim({ status: "payment_pending" }), {
    timeoutMs: 10_000, pollMs: 5_000, sleep: async (ms) => { clock += ms; }, now: () => clock,
  });
  assert.equal(timedOut, null);
});

test("a refused claim says the concrete reason and the way out, never a bare failure", () => {
  const mismatch = new CloudToolError("intent_account_mismatch", undefined, {
    reason: "intent_account_mismatch", boundAccountEmail: "bound@example.com", currentAccountEmail: "other@example.com",
  });
  const text = formatIntentError(mismatch, "wyatt/frely-wechat", "other@example.com");
  assert.match(text, /bound to bound@example\.com/u);
  assert.match(text, /signed in as other@example\.com/u);
  assert.match(text, /frely login --email bound@example\.com/u);
  assert.match(text, /start a new install link/u);
  assert.match(text, /reason: intent_account_mismatch/u);

  assert.match(formatIntentError(new CloudToolError("intent_expired"), "ada/review"), /expired[\s\S]*fresh link[\s\S]*reason: intent_expired/u);
  assert.match(formatIntentError(new CloudToolError("intent_not_found"), "ada/review"), /copied incompletely/u);
  assert.match(formatIntentError(new CloudToolError("intent_product_unavailable"), "ada/review"), /no longer available[\s\S]*https:\/\/frely\.cloud\/@ada/u);
  const delisted = formatIntentError(new CloudToolError("version_unavailable", undefined, { currentLine: "1.1", priceUsd: 59 }), "ada/review");
  assert.match(delisted, /nothing was charged at the old price/u);
  assert.match(delisted, /current line is 1\.1 \(\$59\)/u);
  assert.match(formatIntentError(new CloudToolError("device_offline"), "ada/review"), /queued/u);
  assert.match(formatIntentError(new CloudToolError("tool_unavailable_or_forbidden"), "ada/review"), /frely item install ada\/review/u);
});

test("version_not_owned shows owned lines, the required line, the upgrade price and the buy link", () => {
  const error = new CloudToolError("creator_pass_required", undefined, {
    reason: "version_not_owned", ownedLines: ["1.0"], requiredLine: "1.1", upgradePriceUsd: 12, buyUrl: "https://frely.cloud/@ada/review/install",
  });
  const info = versionNotOwnedOf(error);
  assert.deepEqual(info, { ownedLines: ["1.0"], requiredLine: "1.1", upgradePriceUsd: 12, buyUrl: "https://frely.cloud/@ada/review/install" });
  const text = formatVersionNotOwned(info!, "ada/review");
  assert.match(text, /You own version line 1\.0/u);
  assert.match(text, /line 1\.1 \(>=1\.1\.0 <1\.2\.0\)/u);
  assert.match(text, /Upgrade price: \$12/u);
  assert.match(text, /Buy it here: https:\/\/frely\.cloud\/@ada\/review\/install/u);
  assert.match(text, /reason: version_not_owned/u);
  // A plain missing pass is not dressed up as a version upgrade.
  assert.equal(versionNotOwnedOf(new CloudToolError("creator_pass_required")), null);
});

test("installing keeps the version_not_owned offer and the semver on the result", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-intent-")));
  try {
    const skillId = "skill_0123456789abcdef01234567";
    const call: CloudToolCaller = async (_name, input) => {
      const manifest = { id: skillId, kind: "skill", slug: "review", displayName: "Review", version: 5, semver: "1.1.0",
        hasScripts: false, manifestDigest: "a".repeat(64), premium: { fileCount: 1, totalBytes: 4 }, scan: null };
      if (input.part === "premium") {
        throw new CloudToolError("creator_pass_required", undefined, {
          reason: "version_not_owned", ownedLines: ["1.0"], requiredLine: "1.1", upgradePriceUsd: 12, buyUrl: "https://frely.cloud/@ada/review/install",
        });
      }
      return { manifest, files: [{ path: "SKILL.md", contentBase64: Buffer.from("free").toString("base64"), isScript: false }] };
    };
    const result = await installCloudItem({ name: "ada/review", call, home });
    assert.equal(result.premium, "pass_required");
    assert.equal(result.semver, "1.1.0");
    assert.deepEqual(result.versionNotOwned, { ownedLines: ["1.0"], requiredLine: "1.1", upgradePriceUsd: 12, buyUrl: "https://frely.cloud/@ada/review/install" });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("automatic updates stay inside owned lines; a newer line is only an upgrade offer", () => {
  assert.equal(versionLineOf("1.0.9"), "1.0");
  assert.equal(versionLineOf("1.1.0-beta.1"), "1.1");
  assert.equal(versionLineOf("v2"), null);
  assert.ok(compareSemver("1.0.10", "1.0.9") > 0);
  assert.ok(compareSemver("1.1.0-beta", "1.1.0") < 0);
  assert.deepEqual(pickAutoUpdateTarget(["1.0.1", "1.0.9", "1.1.0", "2.0.0"], ["1.0"]),
    { target: "1.0.9", upgrade: "2.0.0" });
  assert.deepEqual(pickAutoUpdateTarget(["1.0.9", "1.1.2"], ["1.0", "1.1"]),
    { target: "1.1.2", upgrade: null });
  assert.deepEqual(pickAutoUpdateTarget(["1.1.0"], []), { target: null, upgrade: null });
  assert.deepEqual(pickAutoUpdateTarget(["1.1.0"], null), { target: null, upgrade: null });
});

test("subscription sync refuses to cross into an unowned line and reports the upgrade instead", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-intent-")));
  try {
    const skillId = "skill_0123456789abcdef01234567";
    let installs = 0;
    const call: CloudToolCaller = async (name) => {
      assert.equal(name, "skills.subscriptions.list");
      return { items: [{
        skillId, installName: "ada/review", displayName: "Review", channel: "stable", version: 6,
        available: true, needsPass: false, capabilityManifest: null,
        semver: "1.1.0", ownedLines: ["1.0"],
        upgrade: { line: "1.1", semver: "1.1.0", upgradePriceUsd: 12, buyUrl: "https://frely.cloud/@ada/review/install" },
      }] };
    };
    const result = await syncSkillSubscriptions({
      call, home,
      install: async () => { installs += 1; return {}; },
    });
    assert.equal(installs, 0);
    assert.deepEqual(result.skipped, [{ name: "ada/review", reason: "version_not_owned" }]);
    assert.deepEqual(result.upgrades, [{ name: "ada/review", line: "1.1", semver: "1.1.0", upgradePriceUsd: 12, buyUrl: "https://frely.cloud/@ada/review/install" }]);
    assert.match(subscriptionSyncNotice(result), /paid upgrade for \$12/u);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("a failed install reports a short machine-readable reason", () => {
  assert.equal(intentFailureReason(new CloudToolError("creator_pass_required")), "creator_pass_required");
  assert.equal(intentFailureReason(Object.assign(new Error("missing docker"), { code: "preflight_not_ready" })), "preflight_not_ready");
  assert.match(intentFailureReason(new Error("boom\nmore")), /^boom$/u);
});
