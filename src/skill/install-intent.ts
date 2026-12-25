import { CloudToolError, type CloudToolCaller } from "./cloud-item.js";

/**
 * The install-intent funnel on this computer (DESIGN §8/§10): a product page
 * creates an intent, the one-line installer carries its code here, and this
 * CLI claims it for the signed-in account and this device, then either waits
 * for the web payment or continues the Skill install in the same run.
 *
 * Assumed server contract (relay implements it in parallel; field aliases are
 * read tolerantly so a naming difference does not break the funnel):
 *   install_intents.claim  { token, deviceId, deviceName? } (confirm-tier:
 *     the owner approves once on the web; repeat with approvalCode)
 *     -> intent view { status, product: { ref, slug, name, semver, line },
 *          targetLine, claimedBy: { id, email }, alreadyOwned, ownedLines,
 *          installQueued, expiresAt, failureReason, next }
 *   install_intents.report { token, outcome: installed|failed, semver?, reason? }
 * A refused claim is a tool error whose code (or `reason` field) is one of
 * intent_expired / intent_not_found / intent_account_mismatch /
 * intent_product_unavailable / version_unavailable / device_offline, with
 * the bound/current account emails on a mismatch. Nothing here ever binds an
 * intent to a different account silently: a mismatch is shown with the two
 * ways out (sign in as the bound account, or start a new intent).
 */

export type IntentStatus =
  | "created" | "device_linked" | "authenticated" | "payment_pending"
  | "paid" | "installing" | "installed" | "failed";

export interface IntentClaim {
  readonly status: IntentStatus | string;
  /** `username/name` the intent is for, when the server names it. */
  readonly productRef?: string;
  readonly productId?: string;
  readonly productName?: string;
  /** Version line being bought, e.g. "1.0". */
  readonly line?: string;
  /** The account the intent is bound to (shown before anything is charged). */
  readonly accountEmail?: string;
  readonly nextStep?: string;
  /** Where the web payment happens, when unpaid. */
  readonly payUrl?: string;
  /** The account already owns the line, so no payment step is needed. */
  readonly owned?: boolean;
  readonly expiresAt?: string;
  /** Why a failed intent failed, when the server recorded it. */
  readonly reason?: string;
}

const INTENT_CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/u;

/** The intent code from `--intent`, else FRELY_INSTALL_INTENT; undefined when neither is set. */
export function resolveIntentCode(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = flag ?? env.FRELY_INSTALL_INTENT;
  if (raw === undefined || raw.trim() === "") return undefined;
  const code = raw.trim();
  if (!INTENT_CODE.test(code)) {
    throw new Error("--intent takes the install code from the product page link (letters, digits, - and _). Copy the whole install command from the page and run it again; nothing was claimed. (reason: intent_code_invalid)");
  }
  return code;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function text(...values: unknown[]): string | undefined {
  for (const value of values) if (typeof value === "string" && value.trim() !== "") return value;
  return undefined;
}

/** One claim answer as this CLI needs it; unknown fields are ignored, aliases are accepted. */
export function parseIntentClaim(value: Record<string, unknown>): IntentClaim {
  const product = record(value.product);
  const account = record(value.account) ?? record(value.claimedBy);
  const status = text(value.status, value.state) ?? "created";
  const productRef = text(product?.ref, product?.installName, value.productRef, value.installName, value.itemRef);
  const productId = text(product?.id, value.productId);
  const productName = text(product?.name, product?.displayName, value.productName);
  const line = text(value.targetLine, value.line, value.versionLine, product?.line, product?.versionLine);
  const accountEmail = text(value.accountEmail, account?.email);
  const nextStep = text(value.nextStep, value.next);
  const payUrl = text(value.payUrl, value.checkoutUrl, value.buyUrl, value.paymentUrl);
  const expiresAt = text(value.expiresAt);
  const reason = text(value.reason, value.failureReason);
  return {
    status,
    ...(productRef ? { productRef } : {}),
    ...(productId ? { productId } : {}),
    ...(productName ? { productName } : {}),
    ...(line ? { line } : {}),
    ...(accountEmail ? { accountEmail } : {}),
    ...(nextStep ? { nextStep } : {}),
    ...(payUrl ? { payUrl } : {}),
    ...(value.owned === true || value.alreadyOwned === true || value.entitled === true ? { owned: true } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(reason ? { reason } : {}),
  };
}

export type IntentAction = "install" | "pay" | "login" | "done" | "retry_install";

/** What this computer does next for a claimed intent. The server's nextStep wins; the status decides otherwise. */
export function intentAction(claim: IntentClaim): IntentAction {
  const step = (claim.nextStep ?? "").toLowerCase();
  if (["install", "continue", "continue_install", "resume_install", "installing"].includes(step)) return "install";
  if (["pay", "payment", "checkout", "buy", "pay_on_web"].includes(step)) return claim.owned ? "install" : "pay";
  if (["login", "authenticate", "sign_in", "sign-in"].includes(step)) return "login";
  if (["done", "installed", "open", "complete"].includes(step)) return "done";
  switch (claim.status) {
    case "paid": case "installing": return "install";
    case "installed": return "done";
    case "failed": return "retry_install";
    default: return claim.owned ? "install" : "pay";
  }
}

/** Claims the intent for the signed-in account and this device. A refusal throws with its reason code. */
export async function claimInstallIntent(
  call: CloudToolCaller,
  input: { readonly code: string; readonly deviceId?: string | null; readonly deviceName?: string },
): Promise<IntentClaim> {
  const value = await call("install_intents.claim", {
    token: input.code,
    deviceId: input.deviceId ?? `cli-${input.deviceName ?? "device"}`,
    ...(input.deviceName ? { deviceName: input.deviceName } : {}),
  });
  return parseIntentClaim(value);
}

/**
 * Tells the server how the device-side install went, so the product page can
 * advance. Best effort: a report that fails never fails the install itself,
 * and the next claim of the same code reconciles the state.
 */
export async function reportInstallIntent(
  call: CloudToolCaller,
  input: { readonly code: string; readonly status: "installing" | "installed" | "failed"; readonly reason?: string },
): Promise<boolean> {
  // The server records installed/failed; "installing" is its own state after
  // payment, so there is nothing to report for it.
  if (input.status === "installing") return true;
  try {
    await call("install_intents.report", {
      token: input.code, outcome: input.status,
      ...(input.reason ? { reason: input.reason.slice(0, 128) } : {}),
    });
    return true;
  } catch { return false; }
}

/** A short machine-readable reason for a failed install, for the intent record. */
export function intentFailureReason(error: unknown): string {
  if (error instanceof CloudToolError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code !== "") return code;
  const message = error instanceof Error ? error.message : String(error);
  return message.split("\n")[0]!.slice(0, 200) || "install_failed";
}

/**
 * Waits for the web payment by re-claiming (claim is idempotent) until the
 * intent can install, is done, or the budget runs out. Returns the last
 * claim, or null on timeout; a claim error (expired, mismatch) propagates.
 */
export async function waitForIntentPayment(
  claim: () => Promise<IntentClaim>,
  options: {
    readonly timeoutMs?: number;
    readonly pollMs?: number;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly now?: () => number;
    readonly onClaim?: (claim: IntentClaim) => void;
  } = {},
): Promise<IntentClaim | null> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + (options.timeoutMs ?? 30 * 60_000);
  for (;;) {
    const current = await claim();
    options.onClaim?.(current);
    const action = intentAction(current);
    if (action !== "pay" && action !== "login") return current;
    if (now() >= deadline) return null;
    await sleep(options.pollMs ?? 5_000);
  }
}

/** The coverage of one version line, e.g. "1.0" -> ">=1.0.0 <1.1.0". */
export function lineCoverage(line: string): string {
  const match = /^(\d+)\.(\d+)$/u.exec(line);
  if (!match) return line;
  return `>=${match[1]}.${match[2]}.0 <${match[1]}.${Number(match[2]) + 1}.0`;
}

/** The lines that name what was claimed, before any payment or install: product, line, bound account. */
export function formatIntentClaim(claim: IntentClaim, ref: string): string {
  const lines = [`Install link: ${claim.productName ?? claim.productRef ?? ref}${claim.line ? `, version line ${claim.line} (${lineCoverage(claim.line)}, patches in the line included, permanent)` : ""}.`];
  if (claim.accountEmail) lines.push(`Bound account: ${claim.accountEmail}. The purchase and the Skill belong to this account.`);
  if (claim.owned) lines.push("This account already owns this version line; no payment is needed.");
  return lines.join("\n") + "\n";
}

/**
 * A refused claim, in plain words with the reason code and the way out
 * (DESIGN §12: never a bare failure). `currentEmail` is who this computer is
 * signed in as, when known.
 */
export function formatIntentError(error: unknown, ref: string, currentEmail?: string | null): string {
  const fields = error instanceof CloudToolError ? error.fields ?? {} : {};
  const reason = text(fields.reason) ?? (error instanceof CloudToolError ? error.code : intentFailureReason(error));
  const bound = text(fields.boundAccountEmail, fields.accountEmail, record(fields.account)?.email);
  const current = text(fields.currentAccountEmail) ?? currentEmail ?? undefined;
  const productPage = `https://frely.cloud/@${ref.replace(/^@+/u, "")}/install`;
  switch (reason) {
    case "intent_expired":
      return `This install link has expired, so nothing was claimed or charged. Open ${productPage} to get a fresh link for ${ref}, then run its command. (reason: intent_expired)`;
    case "intent_not_found":
      return `Frely does not know this install code; it may have been copied incompletely. Copy the whole install command from ${productPage} and run it again. Nothing was claimed or charged. (reason: intent_not_found)`;
    case "intent_account_mismatch":
      return `This install link is bound to ${bound ?? "a different Frely account"}, but this computer is signed in as ${current ?? "another account"}. Nothing was claimed or charged, and the link was not moved. Either sign in as ${bound ?? "the bound account"} here (frely login --email ${bound ?? "<bound email>"}) and run the same command again, or open ${productPage} while signed in as ${current ?? "your account"} to start a new install link for that account. (reason: intent_account_mismatch)`;
    case "intent_product_unavailable": case "product_unavailable": case "item_unavailable":
      return `${ref} is no longer available on Frely, so this install link cannot continue and nothing was charged. The seller's page is https://frely.cloud/@${ref.split("/")[0]!.replace(/^@+/u, "")}. (reason: ${reason})`;
    case "version_unavailable": case "line_unavailable": case "intent_version_unavailable": {
      const currentLine = text(fields.currentLine, fields.availableLine);
      const price = typeof fields.upgradePriceUsd === "number" ? fields.upgradePriceUsd : typeof fields.priceUsd === "number" ? fields.priceUsd : undefined;
      return `The version line this install link points at is no longer sold, so nothing was charged at the old price.${currentLine ? ` The current line is ${currentLine}${price !== undefined ? ` ($${price})` : ""}.` : ""} Open ${productPage} to see the current version and price, then start from there. (reason: ${reason})`;
    }
    case "device_offline":
      return `This device is not reachable from Frely right now, so the install is queued and will run when it comes back online. Keep this computer on and connected, or run the same command again here. (reason: device_offline)`;
    case "payment_required":
      return `Payment for ${ref} has not completed yet, so the Skill was not installed. Finish paying on the product page (${productPage}), then run the same command again; it continues by itself. (reason: payment_required)`;
    case "tool_unavailable_or_forbidden":
      return `This Frely server does not support install links yet, so the code could not be claimed. Install without it: frely item install ${ref}. (reason: tool_unavailable_or_forbidden)`;
    default: {
      const detail = error instanceof CloudToolError ? error.detail : undefined;
      return `The install link for ${ref} could not be claimed${detail ? `: ${detail}` : ""}. Nothing was charged. Check the connection and run the same command again; if it keeps failing, start from ${productPage}. (reason: ${reason})`;
    }
  }
}

/** What a `creator_pass_required` refusal carries for a version-buyout item (DESIGN §2.5). */
export interface VersionNotOwned {
  readonly ownedLines: readonly string[];
  readonly requiredLine?: string;
  readonly upgradePriceUsd?: number;
  readonly buyUrl?: string;
}

/** Reads the version_not_owned extension fields off a refusal, or null when it is a plain missing pass. */
export function versionNotOwnedOf(error: unknown): VersionNotOwned | null {
  if (!(error instanceof CloudToolError) || error.code !== "creator_pass_required") return null;
  const fields = error.fields ?? {};
  if (fields.reason !== "version_not_owned" && fields.requiredLine === undefined && fields.ownedLines === undefined) return null;
  const ownedLines = Array.isArray(fields.ownedLines) ? fields.ownedLines.filter((line): line is string => typeof line === "string") : [];
  return {
    ownedLines,
    ...(typeof fields.requiredLine === "string" ? { requiredLine: fields.requiredLine } : {}),
    ...(typeof fields.upgradePriceUsd === "number" ? { upgradePriceUsd: fields.upgradePriceUsd } : {}),
    ...(typeof fields.buyUrl === "string" ? { buyUrl: fields.buyUrl } : {}),
  };
}

/** The friendly version_not_owned message: what is owned, what is needed, the upgrade price and where to buy. */
export function formatVersionNotOwned(info: VersionNotOwned, ref: string): string {
  const owned = info.ownedLines.length > 0 ? `You own version line${info.ownedLines.length === 1 ? "" : "s"} ${info.ownedLines.join(", ")} of ${ref} (permanent, patches in the line included).` : `You do not own a version line of ${ref} yet.`;
  const needed = info.requiredLine ? ` This version is in line ${info.requiredLine} (${lineCoverage(info.requiredLine)}), which is a paid upgrade.` : " This version needs a line you do not own.";
  const price = info.upgradePriceUsd !== undefined ? ` Upgrade price: $${info.upgradePriceUsd}.` : "";
  const buy = info.buyUrl ? ` Buy it here: ${info.buyUrl}` : ` Buy it on the product page: https://frely.cloud/@${ref.replace(/^@+/u, "")}/install`;
  return `${owned}${needed}${price}${buy} After paying, run the same command again; your owned lines keep working either way. (reason: version_not_owned)`;
}

/** The version line of a semver ("1.0.9" -> "1.0", "1.1.0-beta" -> "1.1"), or null when it is not a semver. */
export function versionLineOf(semver: string | null | undefined): string | null {
  const match = typeof semver === "string" ? /^(\d+)\.(\d+)\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(semver.trim()) : null;
  return match ? `${match[1]}.${match[2]}` : null;
}

/** Semver order (prerelease below its release); non-semver strings sort below semvers. */
export function compareSemver(a: string, b: string): number {
  const parse = (value: string) => {
    const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/u.exec(value.trim());
    return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4]?.split(".") ?? null } : null;
  };
  const left = parse(a), right = parse(b);
  if (!left || !right) return left ? 1 : right ? -1 : 0;
  for (let i = 0; i < 3; i++) if (left.core[i] !== right.core[i]) return left.core[i]! - right.core[i]!;
  if (left.pre === null || right.pre === null) return left.pre === right.pre ? 0 : left.pre === null ? 1 : -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const xn = /^\d+$/u.test(x) ? Number(x) : null, yn = /^\d+$/u.test(y) ? Number(y) : null;
    if (xn !== null && yn !== null) { if (xn !== yn) return xn - yn; }
    else if (xn !== null || yn !== null) return xn !== null ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

export interface AutoUpdateChoice {
  /** The newest candidate inside an owned line, or null when none may be installed automatically. */
  readonly target: string | null;
  /** The newest candidate in a line the account does not own (an upgrade offer, never auto-installed). */
  readonly upgrade: string | null;
}

/**
 * Automatic updates never cross a version line (DESIGN §2.5): the target is
 * the newest candidate whose line is owned; anything newer in an unowned
 * line is only reported as an upgrade. With no owned lines known (an older
 * server), nothing is chosen here and the caller keeps its previous rule.
 */
export function pickAutoUpdateTarget(candidates: readonly string[], ownedLines: readonly string[] | null | undefined): AutoUpdateChoice {
  if (!ownedLines || ownedLines.length === 0) return { target: null, upgrade: null };
  const owned = new Set(ownedLines);
  let target: string | null = null, upgrade: string | null = null;
  for (const candidate of candidates) {
    const line = versionLineOf(candidate);
    if (line === null) continue;
    if (owned.has(line)) { if (target === null || compareSemver(candidate, target) > 0) target = candidate; }
    else if (upgrade === null || compareSemver(candidate, upgrade) > 0) upgrade = candidate;
  }
  if (upgrade !== null && target !== null && compareSemver(upgrade, target) <= 0) upgrade = null;
  return { target, upgrade };
}
