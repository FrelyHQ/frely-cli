import { assertAppAllowed, ComputerBlockedError, normalizeApp, redactBlockedAppLines } from "./guard.js";
import { downscalePng, pngSize } from "./image.js";
import { needsPermissionText, type OcuBackend, type OcuContent, type OcuResult, type OcuTool } from "./ocu.js";
import { appendComputerAudit, type ComputerAuditEntry } from "./state.js";
import { checkedComputerArguments, computerToolContract } from "./contract.js";
import { leaseFailureIsCurrent, lockedUseUnavailableMessage, lockedUseUnavailableText, type LockedUseLeaseProbe, type LockedUseRetryOutcome } from "./locked-use.js";

const COORDINATE_ARGS: Record<string, string[]> = { click: ["x", "y"], drag: ["from_x", "from_y", "to_x", "to_y"] };
/** A relay frame is capped at 8 MiB including JSON and base64 overhead; stay well under it. */
const MAX_RESULT_BYTES = 6 * 1024 * 1024;

export interface ComputerToolsetOptions {
  backend: OcuBackend;
  /** False only for the unchanged legacy runtime on non-Mac hosts. */
  enforceReviewedArguments?: boolean;
  /** Local key of the two-key rule (false once `frely link computer off` vetoed computer use); checked on every list and call so the veto takes effect at once. */
  isLocallyEnabled: () => Promise<boolean>;
  audit?: (entry: ComputerAuditEntry) => Promise<void>;
  /** Starts the OS permission walkthrough (`open-computer-use doctor`); called at most once per `doctorIntervalMs` when a call fails for lack of permission. */
  runDoctor?: () => Promise<unknown>;
  doctorIntervalMs?: number;
  /** macOS Locked Use recovery trigger, run (throttled) before non-list calls; see prepareLockedUseLease. */
  prepareLockedUse?: () => Promise<unknown>;
  prepareIntervalMs?: number;
  /** Lease evidence used to explain a Locked Use unavailable error concretely. */
  lockedUseProbe?: () => Promise<LockedUseLeaseProbe | null>;
  /** When the current lock episode started (epoch ms), to tell a stale parked broker from a
   * lease that failed this episode. */
  lockedUseLockedSince?: () => Promise<number | null>;
  /** Backoff before each Locked Use retry (restart + prepare between attempts). */
  lockedUseRetryDelaysMs?: number[];
  lockedUseRetryWait?: (ms: number) => Promise<void>;
}

const PERMISSION_HINT = "Computer use needs OS permission on this device. Ask the user to grant Accessibility and Screen Recording to Open Computer Use in System Settings, or run `frely doctor computer` to check, then retry.";

export class ComputerToolset {
  private readonly backend: OcuBackend;
  private readonly enforceReviewedArguments: boolean;
  private readonly isLocallyEnabled: () => Promise<boolean>;
  private readonly audit: (entry: ComputerAuditEntry) => Promise<void>;
  /** original / sent size per app, from its latest screenshot, to map model coordinates back to device pixels. */
  private readonly scales = new Map<string, number>();

  private readonly runDoctor: (() => Promise<unknown>) | undefined;
  private readonly doctorIntervalMs: number;
  private lastDoctor = 0;
  private readonly prepareLockedUse: (() => Promise<unknown>) | undefined;
  private readonly prepareIntervalMs: number;
  private lastPrepare = 0;
  private readonly lockedUseProbe: (() => Promise<LockedUseLeaseProbe | null>) | undefined;
  private readonly lockedUseLockedSince: (() => Promise<number | null>) | undefined;
  private readonly lockedUseRetryDelaysMs: number[];
  private readonly lockedUseRetryWait: (ms: number) => Promise<void>;

  constructor(options: ComputerToolsetOptions) {
    this.runDoctor = options.runDoctor;
    this.doctorIntervalMs = options.doctorIntervalMs ?? 10 * 60_000;
    this.prepareLockedUse = options.prepareLockedUse;
    this.prepareIntervalMs = options.prepareIntervalMs ?? 5 * 60_000;
    this.lockedUseProbe = options.lockedUseProbe;
    this.lockedUseLockedSince = options.lockedUseLockedSince;
    this.lockedUseRetryDelaysMs = options.lockedUseRetryDelaysMs ?? [2_000, 5_000];
    this.lockedUseRetryWait = options.lockedUseRetryWait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.backend = options.backend;
    this.enforceReviewedArguments = options.enforceReviewedArguments !== false;
    this.isLocallyEnabled = options.isLocallyEnabled;
    this.audit = options.audit ?? appendComputerAudit;
  }

  async available(): Promise<boolean> {
    return this.isLocallyEnabled().catch(() => false);
  }

  async listTools(): Promise<OcuTool[]> {
    if (!(await this.available())) return [];
    const tools = await this.backend.listTools();
    return tools.flatMap<OcuTool>((upstream) => {
      const tool = computerToolContract(upstream.name);
      if (!tool) return [];
      if (this.enforceReviewedArguments) return [tool];
      return [{ ...upstream, description: `${(upstream.description ?? "").replace(/\s*This tool is part of plugin `Computer Use`\./u, "")} Controls the user's real desktop on this device.`.trim() }];
    });
  }

  async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<OcuResult> {
    const started = performance.now();
    const tool = name;
    const app = typeof args.app === "string" ? args.app : undefined;
    const finish = (result: OcuResult, reason?: string): OcuResult => {
      void this.audit({ ts: new Date().toISOString(), tool, ...(app ? { app } : {}), ok: !result.isError, ms: Math.round(performance.now() - started), ...(reason ? { reason } : {}) });
      return result;
    };
    const fail = (message: string, reason: string) => finish({ isError: true, content: [{ type: "text", text: message }] }, reason);
    if (!computerToolContract(tool)) return fail(`Unknown tool: ${name}`, "unknown_tool");
    if (!(await this.available())) return fail("Computer use is turned off on this device (`frely link computer off`). Run `frely link computer on` on it to allow it again.", "locally_disabled");
    try {
      if (tool !== "list_apps") {
        try { assertAppAllowed(args.app); } catch (error) {
          if (error instanceof ComputerBlockedError) throw error;
          return fail(error instanceof Error ? error.message : "Invalid app.", "invalid_app");
        }
      }
      let checked = args;
      if (this.enforceReviewedArguments) {
        try { checked = checkedComputerArguments(tool, args); } catch (error) {
          return fail(error instanceof Error ? error.message : "Invalid arguments.", "invalid_arguments");
        }
      }
      const sent = this.scaleCoordinates(tool, checked);
      if (tool !== "list_apps") await this.maybePrepareLockedUse();
      const attempt = await this.callWithLockedUseRetry(tool, sent, signal);
      const result = await this.guideLockedUse(this.guidePermission(attempt.result), attempt.retryOutcome);
      const shaped = tool === "list_apps" ? redactList(result) : this.shapeScreenshots(result, app);
      const lockedOut = shaped.isError && shaped.content.some((item) => item.type === "text" && lockedUseUnavailableText(item.text ?? ""));
      return finish(shaped, lockedOut ? "locked_use_unavailable" : undefined);
    } catch (error) {
      if (error instanceof ComputerBlockedError) return fail(error.message, "blocked");
      const message = error instanceof Error ? error.message : "Computer use failed.";
      if (lockedUseUnavailableText(message)) {
        return fail(await this.lockedUseMessage(), "locked_use_unavailable");
      }
      return fail(message, "backend_error");
    }
  }

  /** Throttled Locked Use recovery trigger; never blocks the call on failure. */
  private async maybePrepareLockedUse(): Promise<void> {
    if (!this.prepareLockedUse) return;
    const now = Date.now();
    if (now - this.lastPrepare < this.prepareIntervalMs) return;
    this.lastPrepare = now;
    await this.prepareLockedUse().catch(() => undefined);
  }

  private static isLockedUseUnavailable(result: OcuResult): boolean {
    return Boolean(result.isError && result.content.some((item) => item.type === "text" && lockedUseUnavailableText(item.text ?? "")));
  }

  /** One backend attempt. The production OCU backend surfaces Locked Use unavailable as a
   * thrown MCP error, not an isError result (observed 2027-01-02 on wyatt-mbp: instant
   * unavailable, retry never ran); normalize that one error into a result so the retry
   * loop and the outcome wording see it. Every other throw propagates unchanged. */
  private async attemptCall(tool: string, sent: Record<string, unknown>, signal?: AbortSignal): Promise<OcuResult> {
    try {
      return await this.backend.callTool(tool, sent, signal);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!lockedUseUnavailableText(message)) throw error;
      return { isError: true, content: [{ type: "text", text: message }] };
    }
  }

  /** Locked Use recovery with backoff: upstream can answer instant-unavailable without ever
   * starting a lease when its parked awaitingManualUnlock state survives a manual
   * unlock+relock (2026-12-25: fresh lock, no new session log, prepare's display sleep did
   * not help). Restarting the upstream process is the cli-side reset; between attempts also
   * re-run prepare so the display wake presents the authentication UI to the fresh process.
   * Only retries the unavailable error, never a call that may have taken effect. */
  private async callWithLockedUseRetry(
    tool: string,
    sent: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ result: OcuResult; retryOutcome?: LockedUseRetryOutcome }> {
    // Probe before the call so a still-unavailable result after the bounded retries can
    // tell a fresh lease failure from upstream never starting a lease (stale parked state).
    const probeBefore = tool === "list_apps" || !this.prepareLockedUse
      ? null
      : await this.lockedUseProbe?.().catch(() => null) ?? null;
    let result = await this.attemptCall(tool, sent, signal);
    if (tool === "list_apps" || !this.prepareLockedUse) return { result };
    let retried = false;
    for (const delay of this.lockedUseRetryDelaysMs) {
      if (!ComputerToolset.isLockedUseUnavailable(result)) return { result };
      retried = true;
      await this.lockedUseRetryWait(delay).catch(() => undefined);
      await this.backend.restart?.().catch(() => undefined);
      this.lastPrepare = Date.now();
      await this.prepareLockedUse().catch(() => undefined);
      result = await this.attemptCall(tool, sent, signal);
    }
    if (!retried || !ComputerToolset.isLockedUseUnavailable(result) || !this.lockedUseProbe) return { result };
    const probeAfter = await this.lockedUseProbe().catch(() => null);
    const freshAttempt = probeAfter !== null &&
      (probeBefore === null || Date.parse(probeAfter.lastAttemptEndedAt) > Date.parse(probeBefore.lastAttemptEndedAt));
    return { result, retryOutcome: freshAttempt ? "fresh-failure" : "no-new-lease" };
  }

  private async lockedUseMessage(retryOutcome?: LockedUseRetryOutcome): Promise<string> {
    const probe = await this.lockedUseProbe?.().catch(() => null) ?? null;
    const lockedSinceMs = await this.lockedUseLockedSince?.().catch(() => null) ?? null;
    return lockedUseUnavailableMessage(probe, leaseFailureIsCurrent(probe, lockedSinceMs), retryOutcome);
  }

  /** Replaces the upstream generic Locked Use error with the lease evidence and the one
   * action that recovers (manual unlock); retrying cannot help while the broker is parked. */
  private async guideLockedUse(result: OcuResult, retryOutcome?: LockedUseRetryOutcome): Promise<OcuResult> {
    if (!ComputerToolset.isLockedUseUnavailable(result)) return result;
    return { isError: true, content: [{ type: "text", text: await this.lockedUseMessage(retryOutcome) }] };
  }

  /** Rewrites the upstream "run open-computer-use doctor" error, which names a command that is not on PATH, and runs doctor for the user. */
  private guidePermission(result: OcuResult): OcuResult {
    if (!result.isError || !result.content.some((item) => item.type === "text" && needsPermissionText(item.text ?? ""))) return result;
    const now = Date.now();
    if (this.runDoctor && now - this.lastDoctor >= this.doctorIntervalMs) {
      this.lastDoctor = now;
      void this.runDoctor().catch(() => undefined);
    }
    return { isError: true, content: [{ type: "text", text: PERMISSION_HINT }] };
  }

  async close(): Promise<void> {
    await this.backend.close();
  }

  private scaleCoordinates(tool: string, args: Record<string, unknown>): Record<string, unknown> {
    const keys = COORDINATE_ARGS[tool];
    const scale = typeof args.app === "string" ? this.scales.get(normalizeApp(args.app)) : undefined;
    if (!keys || !scale || scale === 1) return args;
    const out = { ...args };
    for (const key of keys) if (typeof out[key] === "number") out[key] = Math.round((out[key] as number) * scale);
    return out;
  }

  private shapeScreenshots(result: OcuResult, app: string | undefined): OcuResult {
    let total = 0;
    const content = result.content.map((item): OcuContent => {
      if (item.type !== "image" || typeof item.data !== "string") return item;
      const original = Buffer.from(item.data, "base64");
      const scaled = downscalePng(original);
      if (scaled) {
        if (app) this.scales.set(normalizeApp(app), scaled.scale);
        return { ...item, data: scaled.data.toString("base64"), mimeType: "image/png" };
      }
      // Not a plain PNG we can decode: keep it only if it is already small and not oversized in pixels.
      const size = pngSize(original);
      if (app) this.scales.set(normalizeApp(app), 1);
      if (original.length > 1.5 * 1024 * 1024 || (size && Math.max(size.width, size.height) > 2560)) {
        return { type: "text", text: "Screenshot omitted: it is too large and could not be resized." };
      }
      return item;
    });
    for (const item of content) total += (item.data?.length ?? 0) + (item.text?.length ?? 0);
    if (total > MAX_RESULT_BYTES) return { isError: true, content: [{ type: "text", text: "The result was too large to send. Try a smaller window or lower max_tree_nodes." }] };
    return { ...result, content };
  }
}

function redactList(result: OcuResult): OcuResult {
  return { ...result, content: result.content.map((item) => item.type === "text" && typeof item.text === "string" ? { ...item, text: redactBlockedAppLines(item.text) } : item) };
}
