import type { LocalModelsHub } from "../provider/local-models.js";
import { accountServiceControl, type ServiceControl } from "./service-control.js";
import { PORT_SHARE_TYPES, parseServiceTarget, requirePortShareProof, serviceTargetUrl, type PortShareType, type ServiceTarget } from "./port-target.js";
import { probeTcp } from "./run.js";
import { registerServiceShare } from "./service-run.js";

/**
 * The daemon's side of the relay-made `port_share` tool: the owner, on the Frely web page, turns an endpoint this computer can reach into a share.
 * Every call carries the owner's confirmation bound to the exact URL (see `requirePortShareProof`); a call without it is refused, so an AI client
 * can never use this to make the computer connect to an address of its choosing. Model shares go through `LocalModelsHub` (the Provider flow of
 * `frely service share model`); MCP and A2A shares register a service that the background service keeps connected, as `frely service share --background` does.
 */
export interface PortShareHub {
  handle(args: Record<string, unknown>, meta: unknown, signal: AbortSignal): Promise<unknown>;
}

export interface PortShareHubOptions {
  models: LocalModelsHub;
  control?: () => Promise<ServiceControl>;
  probe?: (target: ServiceTarget) => Promise<boolean>;
}

function text(args: Record<string, unknown>, name: string, max: number): string {
  const value = args[name];
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw new Error(`${name} is required.`);
  return value;
}
function optionalText(args: Record<string, unknown>, name: string, max: number): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length < 1 || value.length > max) throw new Error(`${name} is invalid.`);
  return value;
}

export function createPortShareHub(options: PortShareHubOptions): PortShareHub {
  return {
    async handle(args, meta, signal) {
      const action = args.action;
      if (action !== "probe" && action !== "share") throw new Error("action must be one of probe, share.");
      const type = args.type as PortShareType;
      if (!PORT_SHARE_TYPES.includes(type)) throw new Error("type must be one of model, mcp, a2a.");
      const url = text(args, "url", 2048);
      requirePortShareProof(meta, { action, type, url });
      if (type === "model") {
        if (action === "probe") return options.models.list(url, signal, { confirmed: true });
        const models = Array.isArray(args.models) ? args.models.map((model) => { if (typeof model !== "string") throw new Error("models must be strings."); return model.trim(); }).filter(Boolean) : undefined;
        if (models && models.length > 256) throw new Error("models has too many entries.");
        const name = optionalText(args, "name", 128);
        const slot = optionalText(args, "slot", 64);
        if (args.creator === true && slot) throw new Error("Use either slot or creator, not both.");
        return options.models.share({ url, confirmed: true, ...(models?.length ? { models } : {}), ...(name ? { name } : {}), ...(slot ? { slot } : {}), ...(args.creator === true ? { creator: true } : {}) }, signal);
      }
      const target = parseServiceTarget(url);
      if (serviceTargetUrl(target) !== url) throw new Error("The address must be exactly scheme://host:port.");
      const reachable = await (options.probe ?? probeTcp)(target);
      if (action === "probe") return { url, reachable };
      if (!reachable) throw new Error(`Nothing is listening on ${url} from this computer. Start the ${type.toUpperCase()} service first.`);
      const label = optionalText(args, "label", 60) ?? `local-${type}`;
      const { record } = await registerServiceShare({ type, label, target, background: true }, await (options.control ?? accountServiceControl)());
      return { serviceShareId: record.id, type: record.type, label: record.label, background: true, note: "Kept connected by this computer's background service. It is not a public link: only Frely can reach it." };
    },
  };
}
