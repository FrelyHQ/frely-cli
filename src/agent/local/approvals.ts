import { ensureDevice } from "../../device/control.js";
import { openController, resultData, resultText, type Controller } from "../../controller/client.js";
import { waitForApproval } from "../../controller/approval-wait.js";
import { ControllerError, EXIT } from "../../controller/client.js";
import { approvalOf } from "../../cloud.js";
import { approvedHosts, type LocalAgentRecord } from "./store.js";

/** Who is asking for sites: a local Agent (the default wording) or something else, such as a task, that supplies its own words. */
export type ApprovalSubject = Pick<LocalAgentRecord, "slug" | "network" | "approvals"> & {
  /** Names the asker in the owner's prompt: "The local Agent x" by default. */
  readonly who?: string;
  /** Why the site is wanted, shown to the owner. */
  readonly why?: (host: string) => string;
  /** The command that carries on after approval. */
  readonly command?: string;
};

/** The shape of FrelyMCP's request_permission / approval action=status answers that this file reads. */
export interface ApprovalIo {
  err(text: string): void;
  /** A person is at the terminal and can be waited for. */
  interactive: boolean;
}

export interface ApprovalDeps {
  open?: () => Promise<Controller>;
  deviceId?: () => Promise<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  waitMs?: number;
}

/** When the relay does not say, an approval is taken to last as long as its default window. */
const DEFAULT_WINDOW_MS = 12 * 3_600_000;

/** The FrelyMCP resource name for one site. The relay shows it to the owner as "connect to <site>". */
export const siteResource = (host: string): string => `net:${host}`;

/**
 * Makes sure every site the Agent listed in frely.yaml is approved, asking the owner through the same approval link as any other
 * device permission. Returns the approvals gained (site -> end time). A site the owner declines is left out and the Agent starts without it.
 * Without a person at the terminal a pending request ends the command with exit code 3 and the link; run the command again after approving.
 */
export async function approveSites(record: ApprovalSubject, io: ApprovalIo, deps: ApprovalDeps = {}): Promise<Record<string, string>> {
  const now = deps.now ?? Date.now;
  const open = deps.open ?? (() => openController());
  const missing = record.network.filter((host) => !approvedHosts(record, now()).includes(host));
  const gained: Record<string, string> = {};
  if (missing.length === 0) return gained;
  const controller = await open();
  try {
    const device = await (deps.deviceId ?? (async () => (await ensureDevice()).deviceId))();
    for (const host of missing) {
      const end = await approveSite(controller, device, record, host, io, deps);
      if (end) gained[host] = end;
    }
  } finally {
    await controller.close().catch(() => undefined);
  }
  return gained;
}

async function approveSite(controller: Controller, device: string, record: ApprovalSubject, host: string, io: ApprovalIo, deps: ApprovalDeps): Promise<string | undefined> {
  const now = deps.now ?? Date.now;
  const result = await controller.call("request_permission", {
    device, resource: siteResource(host), mode: "window",
    reason: (record.why ? record.why(host) : `The local Agent ${record.slug} lists ${host} in its frely.yaml.`).slice(0, 300),
    command: record.command ?? `frely agent start ${record.slug}`,
  });
  const data = resultData(result);
  // The relay's current answer carries an `approval` object; older servers used `shortCode` / `approveUrl`. A tool error that still carries an approval is a pending one.
  const approval = data ? approvalOf({ ...data, url: data.url ?? data.approveUrl }) : null;
  if (!data || (result.isError === true && !approval)) throw new ControllerError(`Could not ask for approval of ${host}: ${resultText(result) || "no answer"}`, EXIT.tool);
  const status = data.status;
  if (status === "allowed") return typeof data.expiresAt === "string" ? data.expiresAt : new Date(now() + DEFAULT_WINDOW_MS).toISOString();
  if (status === "not_needed") return new Date(now() + DEFAULT_WINDOW_MS).toISOString();
  if (!approval || (status !== "pending" && result.isError !== true)) throw new ControllerError(`Could not ask for approval of ${host}: ${resultText(result) || String(status)}`, EXIT.tool);
  io.err(`${record.who ?? record.slug} wants to connect to ${host}. Approve it here (you choose how long):\n${approval.url}\nCode: ${approval.code.slice(0, 4)}-${approval.code.slice(4)}\n`);
  if (!io.interactive) {
    throw new ControllerError(`Approval needed for ${host}. Open the link above, approve it, then run the same command again.`, EXIT.approval);
  }
  io.err("Waiting for your decision…\n");
  const outcome = await waitForApproval(controller, { code: approval.code }, deps.waitMs ?? 2 * 3_600_000, { now, ...(deps.sleep ? { sleep: deps.sleep } : {}), ...(deps.pollMs !== undefined ? { intervalMs: deps.pollMs } : {}) });
  if (outcome.status === "approved") return typeof outcome.data?.expiresAt === "string" ? outcome.data.expiresAt : new Date(now() + DEFAULT_WINDOW_MS).toISOString();
  if (outcome.status === "denied") { io.err(`${host} was declined; ${record.slug} will run without it.\n`); return undefined; }
  if (outcome.status === "expired" || outcome.status === "revoked") { io.err(`The request for ${host} ended without an answer; ${record.slug} will run without it.\n`); return undefined; }
  if (outcome.status === "error") throw new ControllerError(`Could not check the approval of ${host}: ${outcome.message}`, EXIT.tool);
  throw new ControllerError(`Still waiting for approval of ${host}. Run the same command again to keep waiting.`, EXIT.approval);
}
