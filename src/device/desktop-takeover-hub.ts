import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { desktopOptOutPath } from "../desktop/command.js";
import { refreshAccountTrust } from "./control.js";
import { DesktopHelper, desktopHelperAvailable, type DesktopHelperDeps, type DesktopReady } from "./desktop-helper.js";
import { observeIdentity } from "../trust/observe.js";
import { jcs } from "../trust/jcs.js";
import { verifyApproval, type SignedApproval } from "../trust/record.js";
import { readTrustWithReason, type TrustRefresh } from "../trust/sync.js";
import { NO_TRUST_MESSAGE, TrustError } from "../trust/webauthn.js";

/**
 * The daemon's side of the relay-made `desktop_takeover` tool: the owner watches and drives one screen of this Mac from a phone.
 *
 * Separate from browser takeover, with stricter rules: every call carries the relay's stamp of the owner's web request, and `start`
 * also needs an Owner passkey approval for exactly this session, screen and end time, which this device verifies itself against its
 * pinned trust record. A session lasts at most 30 minutes, uses one screen, and ends when the connection, the lease, the helper or the
 * Mac (lock, user switch, the menu bar Stop) ends it.
 */
export const DESKTOP_TAKEOVER_TOOL = "desktop_takeover";
export const DESKTOP_TAKEOVER_META_KEY = "frely/desktopTakeover";
export const DESKTOP_TAKEOVER_APPROVAL_META_KEY = "frely/desktopTakeoverApproval";
export const DESKTOP_TAKEOVER_GRANT = "desktop_takeover";
export const DESKTOP_TAKEOVER_MAX_LEASE_MS = 30 * 60_000 + 60_000;
const LEASE_ID = /^[A-Za-z0-9_-]{16,96}$/u;
const START_TIMEOUT_MS = 20_000;
const INPUT_TYPES = new Set(["move", "click", "scroll", "text", "key"]);

export type DesktopDisplayChoice = "test" | number;

export interface DesktopLink {
  /** Sends one H.264 access unit on the current connection; false when it was not sent (no queue, no retry). */
  publish(lease: { id: string; expiresAt: number; signal: AbortSignal; isCurrent: () => boolean }, frame: Uint8Array): boolean;
  end(id: string): void;
  connection: AbortSignal;
}
export type DesktopMessage = { type: "input"; id: string; input: unknown } | { type: "stop"; id: string };

export interface DesktopTakeoverHub {
  handle(args: Record<string, unknown>, meta: unknown, signal: AbortSignal): Promise<unknown>;
  attach(link: DesktopLink): void;
  receive(message: DesktopMessage): void;
}

/** What the owner's passkey signs for one start: the session, the screen and the end time, nothing else. */
export function desktopTakeoverBinding(input: { id: string; display: DesktopDisplayChoice; expiresAt: number }): string {
  return createHash("sha256").update(jcs({ id: input.id, display: input.display, exp: input.expiresAt })).digest("base64url");
}

interface Proof { approvalId: string; action: string; id?: string; display?: DesktopDisplayChoice }
function requireProof(meta: unknown, expected: { action: string; id?: string; display?: DesktopDisplayChoice }): void {
  const proof = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[DESKTOP_TAKEOVER_META_KEY] as Partial<Proof> | undefined : undefined;
  if (!proof || typeof proof !== "object" || typeof proof.approvalId !== "string" || !proof.approvalId || proof.action !== expected.action ||
      proof.id !== expected.id || proof.display !== expected.display) {
    throw new Error("This desktop takeover was not requested from the Frely web page for this device.");
  }
}

export interface DesktopTakeoverHubOptions {
  available?: () => boolean;
  now?: () => number;
  helper?: DesktopHelperDeps;
  openHelper?: typeof DesktopHelper.open;
  /** Verifies the owner's passkey approval for a start; the default checks it against this device's pinned trust record. */
  verifyStart?: (approval: unknown, binding: { id: string; display: DesktopDisplayChoice; expiresAt: number }, now: number) => Promise<void>;
  refreshTrust?: TrustRefresh;
}

async function verifyStartApproval(approval: unknown, binding: { id: string; display: DesktopDisplayChoice; expiresAt: number }, now: number, refreshTrust?: TrustRefresh): Promise<void> {
  const identity = observeIdentity();
  if (!identity) throw new TrustError("device_not_bound");
  const { trust, problem } = await readTrustWithReason({ relayUrl: identity.relayUrl, userId: identity.userId }, refreshTrust ?? refreshAccountTrust);
  if (!trust) throw new TrustError("no_trust_record", problem ?? NO_TRUST_MESSAGE);
  if (!approval || typeof approval !== "object") throw new TrustError("approval_missing");
  const payload = verifyApproval(approval as SignedApproval, { record: trust.record, device: identity.device, deviceKey: identity.deviceKey, now });
  if (payload.grant.kind !== DESKTOP_TAKEOVER_GRANT || payload.grant.mode !== "once" || payload.grant.resource !== binding.id || payload.id !== binding.id) throw new TrustError("wrong_grant");
  if (payload.ctl !== undefined || payload.scope !== undefined) throw new TrustError("approval_invalid");
  if (payload.bind?.tool !== DESKTOP_TAKEOVER_TOOL || payload.bind.cmdHash !== desktopTakeoverBinding(binding)) throw new TrustError("bind_mismatch");
}

function parseInput(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (input.type === "keyframe") return { type: "keyframe" };
  if (input.type === "settings") {
    const out: Record<string, unknown> = { type: "settings" };
    for (const key of ["maxWidth", "fps", "bitrate"] as const) if (Number.isSafeInteger(input[key])) out[key] = input[key];
    return out;
  }
  if (typeof input.type !== "string" || !INPUT_TYPES.has(input.type)) return undefined;
  // The helper checks every field again; only plain values pass through.
  const out: Record<string, unknown> = { type: input.type };
  for (const key of ["x", "y", "dx", "dy"] as const) if (typeof input[key] === "number" && Number.isFinite(input[key])) out[key] = input[key];
  if (Number.isSafeInteger(input.count)) out.count = input.count;
  if (input.button === "left" || input.button === "right") out.button = input.button;
  if (typeof input.text === "string" && input.text.length <= 500) out.text = input.text;
  if (typeof input.key === "string" && input.key.length <= 16) out.key = input.key;
  return out;
}

function parseSettings(value: unknown): { maxWidth?: number; fps?: number; bitrate?: number } {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const out: { maxWidth?: number; fps?: number; bitrate?: number } = {};
  if (Number.isSafeInteger(input.maxWidth)) out.maxWidth = input.maxWidth as number;
  if (Number.isSafeInteger(input.fps)) out.fps = input.fps as number;
  if (Number.isSafeInteger(input.bitrate)) out.bitrate = input.bitrate as number;
  return out;
}

function parseDisplay(value: unknown): DesktopDisplayChoice | undefined {
  if (value === "test") return "test";
  return Number.isSafeInteger(value) && (value as number) > 0 ? value as number : undefined;
}

export function createDesktopTakeoverHub(options: DesktopTakeoverHubOptions = {}): DesktopTakeoverHub {
  // Installed by `frely link desktop on` and not blocked by `frely link desktop off`.
  const available = options.available ?? (() => desktopHelperAvailable() && !existsSync(desktopOptOutPath()));
  const now = options.now ?? Date.now;
  const open = options.openHelper ?? DesktopHelper.open;
  const verifyStart = options.verifyStart ?? ((approval, binding, at) => verifyStartApproval(approval, binding, at, options.refreshTrust));
  /** Session ids already started: one passkey approval starts one session, once. */
  const used = new Map<string, number>();
  let link: DesktopLink | undefined;
  let current: { id: string; helper: DesktopHelper | undefined; stop: AbortController } | undefined;

  const endCurrent = (id: string) => {
    if (current?.id !== id) return;
    const ending = current;
    current = undefined;
    ending.stop.abort();
    ending.helper?.close("stopped_by_owner");
  };

  return {
    attach(next) {
      link = next;
      next.connection.addEventListener("abort", () => { if (link === next) { link = undefined; if (current) endCurrent(current.id); } }, { once: true });
    },

    receive(message) {
      if (!current || message.id !== current.id) return;
      if (message.type === "stop") { endCurrent(message.id); return; }
      const input = parseInput(message.input);
      if (!input || !current.helper) return;
      if (input.type === "keyframe") current.helper.keyFrame();
      else if (input.type === "settings") current.helper.settings(input);
      else current.helper.input(input);
    },

    async handle(args, meta, signal) {
      const action = args.action;
      if (action === "status") {
        requireProof(meta, { action });
        if (!available()) return { installed: false, setup: "frely link desktop on" };
        if (current) throw new Error("A desktop takeover is running on this Mac.");
        const { helper, ready } = await open({}, options.helper, AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MS)]));
        helper.close("status_only");
        return { installed: true, ...ready };
      }
      if (!available()) throw new Error("Desktop takeover is not set up on this Mac. Run `frely link desktop on` there.");
      const id = args.id;
      if (typeof id !== "string" || !LEASE_ID.test(id)) throw new Error("id is required.");
      if (action === "stop") {
        requireProof(meta, { action, id });
        endCurrent(id);
        return { stopped: true };
      }
      if (action !== "start") throw new Error("action must be one of status, start, stop.");
      const display = parseDisplay(args.display), expiresAt = args.expiresAt;
      if (display === undefined) throw new Error("display must be \"test\" or a display id.");
      if (!Number.isSafeInteger(expiresAt) || (expiresAt as number) <= now() || (expiresAt as number) - now() > DESKTOP_TAKEOVER_MAX_LEASE_MS) throw new Error("expiresAt must be within 30 minutes.");
      requireProof(meta, { action, id, display });
      for (const [key, until] of used) if (until < now()) used.delete(key);
      if (used.has(id)) throw new TrustError("approval_used");
      const approval = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[DESKTOP_TAKEOVER_APPROVAL_META_KEY] : undefined;
      await verifyStart(approval, { id, display, expiresAt: expiresAt as number }, now());
      used.set(id, (expiresAt as number) + 60_000);
      const live = link;
      if (!live || live.connection.aborted) throw new Error("This device is not connected for desktop takeover.");
      if (current) endCurrent(current.id);

      const stop = new AbortController();
      const entry: { id: string; helper: DesktopHelper | undefined; stop: AbortController } = { id, helper: undefined, stop };
      current = entry;
      const isCurrent = () => current === entry && !stop.signal.aborted && (expiresAt as number) > now() && link === live && !live.connection.aborted;
      const expiry = setTimeout(() => endCurrent(id), (expiresAt as number) - now());
      expiry.unref();
      stop.signal.addEventListener("abort", () => clearTimeout(expiry), { once: true });

      let startedResolve!: (info: { width: number; height: number; codec: string }) => void;
      let startedReject!: (error: Error) => void;
      const started = new Promise<{ width: number; height: number; codec: string }>((resolve, reject) => { startedResolve = resolve; startedReject = reject; });
      const timer = setTimeout(() => startedReject(new Error("The screen did not start in time.")), START_TIMEOUT_MS);
      timer.unref();
      const onEnd = (reason: string) => {
        startedReject(new Error(endMessage(reason)));
        if (current !== entry) return;
        current = undefined;
        stop.abort();
        if (link === live && !live.connection.aborted) live.end(id);
      };
      try {
        let ready: DesktopReady;
        ({ helper: entry.helper, ready } = await open({
          onStarted: (info) => startedResolve(info),
          onFrame: (frame) => { if (isCurrent()) live.publish({ id, expiresAt: expiresAt as number, signal: stop.signal, isCurrent }, frame); },
          onError: (code) => { startedReject(new Error(endMessage(code))); endCurrent(id); },
          onEnd,
        }, options.helper, stop.signal));
        if (stop.signal.aborted) { entry.helper.close("stopped_by_owner"); throw new Error("The desktop takeover ended."); }
        if (!ready.screenCapture) throw new Error(endMessage("screen_capture_not_allowed"));
        if (!ready.accessibility) throw new Error(endMessage("input_not_allowed"));
        entry.helper.start(display, parseSettings(args.settings));
        const info = await Promise.race([started, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }))]);
        return { id, ...info };
      } catch (error) {
        endCurrent(id);
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function endMessage(reason: string): string {
  switch (reason) {
    case "screen_capture_not_allowed":
    case "input_not_allowed":
      return "This Mac has not allowed Frely Desktop Helper to record the screen and control the mouse and keyboard yet. Run `frely link desktop on` on the Mac and turn both on.";
    case "test_screen_unavailable": return "The test screen could not be created on this Mac.";
    case "display_not_found": return "That screen is not connected to this Mac.";
    case "screen_locked": return "The Mac locked its screen, so the takeover ended.";
    case "session_inactive": return "The Mac switched to another user, so the takeover ended.";
    case "stopped_on_mac": return "The takeover was stopped on the Mac.";
    default: return "The desktop takeover ended.";
  }
}
