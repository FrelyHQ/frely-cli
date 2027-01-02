import {
  rerouteAfterScreenLocked,
  routeDriver,
  type DriverId,
  type DriverStatus,
  type LockState,
  type RouteDecision,
} from "./driver-router.js";
import type { OcuBackend, OcuResult, OcuTool } from "./ocu.js";

export interface RoutingBackendOptions {
  cua?: OcuBackend;
  ocu?: OcuBackend;
  /** Fresh driver status per decision; discovery results are not cached. */
  discover: () => Promise<{ cua: DriverStatus; ocu: DriverStatus }>;
  /** Fresh lock state per decision; never cached. */
  lockState: () => Promise<LockState>;
  /** Observability hook: every decision, including switches and errors. */
  onDecision?: (decision: RouteDecision) => void;
}

/**
 * One unified computer tool surface over the external drivers. Each call
 * re-reads lock state and driver status, applies the routing decision
 * with task stickiness, and dispatches to the chosen backend. A Cua
 * screen_locked refusal (nothing was sent) re-routes once to OCU; the
 * switch invalidates element references, so the result tells the caller
 * to take a fresh snapshot before acting on indexes again.
 */
const SNAPSHOT_TOOLS = new Set(["get_app_state", "list_apps", "list_windows"]);
const REFERENCE_KEYS = ["element_index", "element_token", "elementIndex", "index"];
function carriesReference(args: Record<string, unknown>): boolean {
  return REFERENCE_KEYS.some((key) => args[key] !== undefined);
}

export class RoutingBackend implements OcuBackend {
  private readonly backends: Partial<Record<DriverId, OcuBackend>>;
  private readonly discover: RoutingBackendOptions["discover"];
  private readonly lockState: RoutingBackendOptions["lockState"];
  private readonly onDecision: RoutingBackendOptions["onDecision"];
  private bound: DriverId | undefined;
  private previousLock: LockState | undefined;

  constructor(options: RoutingBackendOptions) {
    this.backends = { ...(options.cua ? { cua: options.cua } : {}), ...(options.ocu ? { ocu: options.ocu } : {}) };
    this.discover = options.discover;
    this.lockState = options.lockState;
    this.onDecision = options.onDecision;
  }

  /** Late-wire a backend discovered after construction (external drivers). */
  setBackend(driver: DriverId, backend: OcuBackend): void {
    this.backends[driver] = backend;
  }

  /** Locked Use belongs to OCU, so the toolset's restart-between-retries must reach the
   * OCU backend through this router; without it restart?.() was a no-op in production and
   * the parked awaitingManualUnlock upstream process was never reset (td_1b7839d1). No OCU
   * wired: no-op. Bound stays/becomes ocu: restart only happens on the locked retry path,
   * and the retry must dispatch to the fresh OCU process without a spurious driver switch. */
  async restart(): Promise<void> {
    const ocu = this.backends.ocu;
    if (!ocu) return;
    this.bound = "ocu";
    await ocu.restart?.();
  }

  async listTools(): Promise<OcuTool[]> {
    const backend = this.backends.cua ?? this.backends.ocu;
    return backend ? backend.listTools() : [];
  }

  private async decide(): Promise<RouteDecision> {
    const [lockState, status] = await Promise.all([this.lockState(), this.discover()]);
    const decision = routeDriver({
      lockState,
      cua: status.cua,
      ocu: status.ocu,
      ...(this.bound ? { boundDriver: this.bound } : {}),
      ...(this.previousLock ? { previousLockState: this.previousLock } : {}),
    });
    this.previousLock = lockState;
    this.onDecision?.(decision);
    return decision;
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<OcuResult> {
    const decision = await this.decide();
    if (!decision.ok || !decision.driver) {
      const error = decision.error!;
      return { isError: true, content: [{ type: "text", text: `${error.message} ${error.guidance} (code: ${error.code})` }] };
    }
    const driver = decision.driver;
    const backend = this.backends[driver];
    if (!backend) {
      return { isError: true, content: [{ type: "text", text: `Driver ${driver} was selected but no backend is wired for it.` }] };
    }
    const switched = decision.switched;
    this.bound = driver;
    if (switched && !SNAPSHOT_TOOLS.has(name) && carriesReference(args)) {
      return this.resnapshotRequired(driver, name);
    }
    try {
      const result = await backend.callTool(name, args, signal);
      return switched ? this.noteSwitch(result, driver) : result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (driver === "cua" && /screen_locked/u.test(message) && this.backends.ocu) {
        // Cua refused before sending anything; re-route once to OCU.
        const status = await this.discover();
        const rerouted = rerouteAfterScreenLocked({ cua: status.cua, ocu: status.ocu, boundDriver: "cua" });
        this.previousLock = "locked";
        this.onDecision?.(rerouted);
        if (rerouted.ok && rerouted.driver === "ocu") {
          this.bound = "ocu";
          if (!SNAPSHOT_TOOLS.has(name) && carriesReference(args)) {
            return this.resnapshotRequired("ocu", name);
          }
          const result = await this.backends.ocu.callTool(name, args, signal);
          return this.noteSwitch(result, "ocu");
        }
        if (rerouted.error) {
          return { isError: true, content: [{ type: "text", text: `${rerouted.error.message} ${rerouted.error.guidance} (code: ${rerouted.error.code})` }] };
        }
      }
      throw error;
    }
  }

  private resnapshotRequired(driver: DriverId, tool: string): OcuResult {
    return {
      isError: true,
      content: [{ type: "text", text: `Driver switched to ${driver} mid-task; element references from the previous driver are invalid, so ${tool} was not dispatched. Take a fresh get_app_state snapshot on ${driver} and resume from the task checkpoint with the new references. (code: resnapshot_required)` }],
    };
  }

  private noteSwitch(result: OcuResult, driver: DriverId): OcuResult {
    if (result.isError) return result;
    return {
      ...result,
      content: [
        { type: "text", text: `[driver switched to ${driver}; previous element references are invalid, take a fresh get_app_state snapshot before using element indexes]` },
        ...result.content,
      ],
    };
  }

  async close(): Promise<void> {
    await Promise.all(Object.values(this.backends).map((backend) => backend.close().catch(() => undefined)));
  }
}
