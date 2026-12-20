import { openController, type Controller } from "../controller/client.js";
import { ensureDevice } from "../device/control.js";
import { accountRelayCaller, runConfirmOperation, type ConfirmOperationInput, type ShareHeartbeat } from "./control.js";
import { parseServiceGrant, parseServiceRecord, type ServiceGrant, type ServiceShareRecord, type ServiceType } from "./service-config.js";

const SERVICES_PATH = "/api/user/device-relay/services";

export interface ServiceControl {
  register(input: { type: ServiceType; label: string }): Promise<ServiceShareRecord>;
  list(): Promise<ServiceShareRecord[]>;
  remove(serviceShareId: string): Promise<void>;
  session(serviceShareId: string): Promise<ServiceGrant>;
  heartbeat(sessionId: string): Promise<ShareHeartbeat>;
  revoke(sessionId: string): Promise<void>;
}

/**
 * Calls Frely's service route as the signed-in user. Only the type and label are registered; the local port never leaves this computer.
 * This is the owner/CLI path: the owner is at the terminal or confirmed the exact address on the web page, so no approval round is needed.
 * An agent-proposed registration never uses it — see `AgentServiceRegisterControl`.
 */
export async function accountServiceControl(): Promise<ServiceControl> {
  const call = await accountRelayCaller(SERVICES_PATH);
  return {
    async register(input) {
      const device = await ensureDevice();
      return parseServiceRecord(await call({ action: "register", deviceId: device.deviceId, type: input.type, label: input.label }));
    },
    async list() {
      const value = await call({ action: "list" });
      const items = value && typeof value === "object" ? (value as { items?: unknown }).items : undefined;
      if (!Array.isArray(items)) throw new Error("Frely returned an invalid service list.");
      return items.map(parseServiceRecord);
    },
    async remove(serviceShareId) { await call({ action: "remove", serviceShareId }); },
    async session(serviceShareId) { return parseServiceGrant(await call({ action: "session", serviceShareId })); },
    async heartbeat(sessionId) {
      const value = await call({ action: "heartbeat", sessionId });
      if (!value || typeof value !== "object" || typeof (value as { active?: unknown }).active !== "boolean") throw new Error("Frely returned an invalid service status.");
      return value as ShareHeartbeat;
    },
    async revoke(sessionId) { await call({ action: "revoke", sessionId }); },
  };
}

/** An agent-proposed MCP/A2A registration: the exact loopback target the owner is asked to approve, with its type and label. */
export interface AgentServiceRegisterInput extends ConfirmOperationInput {
  readonly type: ServiceType;
  readonly label: string;
  /** The exact target as `scheme://host:port` (loopback only; the hub refuses anything else before this is called). Sent as `url`, shown on the approval page, and discarded by the relay once approved: the registration itself never stores it. */
  readonly url: string;
}

/**
 * Registering a service an AI client proposed. Unlike the owner/CLI route above this goes through the confirm-level account operation
 * `services.register`, so the owner approves the exact url, type and label in their browser before anything is registered; the device
 * cannot register it with its bearer credential alone. `remove` undoes a registration that landed after its pending share was stopped.
 */
export interface AgentServiceRegisterControl {
  register(input: AgentServiceRegisterInput): Promise<ServiceShareRecord>;
  remove(serviceShareId: string): Promise<void>;
}

/**
 * Registers through `services.register` (see `runConfirmOperation`): the first call asks for the owner's approval of exactly
 * `{ deviceId, type, url, label }`, the repeat after approval — the same input plus the approval code — performs the registration and
 * returns the service record (`{ serviceShareId, deviceId, type, label, url, createdAt }`), which the daemon then saves as a background
 * service and keeps connected through the existing services session (stcp) supervision. A resumed pending share
 * passes its saved `approvalCode` and skips straight to the wait. There is no fallback to the bearer register route: on a relay without
 * `services.register` this fails and the pending share records the failure.
 */
export async function registerServiceViaApproval(controller: Pick<Controller, "call">, input: AgentServiceRegisterInput & { deviceId: string }): Promise<ServiceShareRecord> {
  const value = await runConfirmOperation(controller, "services.register",
    { deviceId: input.deviceId, type: input.type, url: input.url, label: input.label }, input, {
      noun: "service registration", notDone: "The service was not registered.",
      retry: "Share it again and approve it in your browser.",
      failure: "Frely could not register the service",
    }, () => undefined);
  return parseServiceRecord(value);
}

export async function accountAgentServiceRegisterControl(): Promise<AgentServiceRegisterControl> {
  const device = await ensureDevice();
  return {
    async register(input) {
      const controller = await openController();
      try {
        const record = await registerServiceViaApproval(controller, { ...input, deviceId: device.deviceId });
        if (record.deviceId !== device.deviceId) {
          await (await accountServiceControl()).remove(record.id).catch(() => undefined);
          throw new Error("Frely registered the service on a different device than the owner approved; it was removed.");
        }
        return record;
      } finally { await controller.close().catch(() => undefined); }
    },
    async remove(serviceShareId) { await (await accountServiceControl()).remove(serviceShareId); },
  };
}
