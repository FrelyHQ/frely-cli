import { requireLogin } from "../auth.js";
import { ensureDevice } from "../device/control.js";
import { installDeviceRelayService } from "../service.js";
import { relayAllowanceLines } from "../share/allowance.js";
import type { ShareOrigin } from "../share/origin.js";
import { fetchRelayUsage, listPersonalProviderSlots, prepareLocalProvider } from "./control.js";
import { discoverLocalModels, LocalModelAuthError } from "./local.js";
import { isSupportedLocalModelName, listLocalProviders, normalizeLocalOpenAiBaseUrl, normalizeLoopbackOpenAiBaseUrl, saveLocalProvider, type LocalProviderBinding } from "./state.js";

export interface ShareLocalProviderInput {
  driver: "ollama" | "openai-compatible";
  /** Loopback `/v1` URL; defaults by driver. */
  url?: string;
  /** Model ids to publish; omitted means every model the server reports. */
  models?: string[];
  /** A specific empty personal Provider slot. */
  slot?: string;
  /** Skip the personal slot and publish as a Creator Provider. */
  creator?: boolean;
  name?: string;
  /** The endpoint may be a private network address. Set only by the CLI after the owner confirmed it at the terminal, never from a remote request. */
  lan?: boolean;
  maxConcurrent?: number;
  /** False inside the running daemon: reinstalling its own service would restart the process serving this call. */
  installService?: boolean;
  /** Who is sharing: the owner on the web, an AI client, or the CLI (default). Kept on the binding for the unified share list. */
  origin?: ShareOrigin;
}

export interface ShareLocalProviderResult {
  provider: LocalProviderBinding;
  slot: "personal" | "creator";
  /** A Provider prepared earlier by a share that did not finish was connected instead of creating a new one. */
  resumed: boolean;
  /** The Provider's page on Frely, where the owner enables it (every Provider starts disabled) and sets its upstream key when it needs one. */
  configureUrl: string;
  /** The endpoint wants an API key: the Provider has no models until the key is set on Frely, which then reads the models and enables it. */
  needsKey?: true;
}

/** The Provider's page on Frely (the Providers page opened on it), where it is enabled and its upstream key is typed. */
export function providerConfigureUrl(providerId: string, relayUrl: string): string {
  return `${relayUrl}/user/create/providers?provider=${encodeURIComponent(providerId)}`;
}

/** What the share prints when the Provider still needs its key: the key is typed on Frely, never on this computer. */
export function providerNeedsKeyHint(providerId: string, relayUrl: string): string {
  return `Provider ${providerId} is prepared. Set its API key in Frely to enable it: ${providerConfigureUrl(providerId, relayUrl)}`;
}

type Log = (text: string) => void;

/** The binding an older CLI prepared for this very address and never finalized, which this share resumes instead of creating a Provider. */
export function resumableProvider(providers: readonly LocalProviderBinding[], baseUrl: string): LocalProviderBinding | undefined {
  return providers.find((provider) => provider.pending && provider.baseUrl === baseUrl);
}

let inflight: Promise<void> = Promise.resolve();

/** Prepares (or resumes) a local Provider and connects this device to the Device Relay. One share runs at a time per process. */
export async function shareLocalProvider(input: ShareLocalProviderInput, log: Log): Promise<ShareLocalProviderResult> {
  const run = inflight.then(() => shareOnce(input, log));
  inflight = run.then(() => undefined, () => undefined);
  return run;
}

async function shareOnce(input: ShareLocalProviderInput, log: Log): Promise<ShareLocalProviderResult> {
  await requireLogin();
  const device = await ensureDevice();
  const installService = input.installService !== false;
  const driver = input.driver;
  const defaultUrl = driver === "ollama" ? "http://127.0.0.1:11434/v1" : "http://127.0.0.1:8080/v1";
  const baseUrl = input.lan === true ? normalizeLocalOpenAiBaseUrl(input.url ?? defaultUrl) : normalizeLoopbackOpenAiBaseUrl(input.url ?? defaultUrl);
  // Only a binding an older CLI prepared for this very address and never finalized is resumed (once); one for another address would
  // otherwise capture every later share, as nothing clears `pending` any more: a Provider shared without models simply waits for its key on Frely.
  const pending = resumableProvider(await listLocalProviders(), baseUrl);
  if (pending) {
    log(`Resuming prepared Provider ${pending.providerId}.\n`);
    const { pending: _unfinished, ...rest } = pending;
    const resumed = { ...rest, origin: input.origin ?? rest.origin ?? "cli" as const };
    await saveLocalProvider(resumed);
    const ready = await connectLocalProvider(resumed, log, installService);
    return { ...ready, slot: pending.slot ?? "personal", resumed: true };
  }
  const selected = input.models?.map((value) => value.trim()).filter(Boolean);
  // Models the endpoint reports without a key; a server that wants one is shared without models and Frely fills them in when the key is set there.
  const models = selected?.length ? [...new Set(selected)] : await discoverLocalModels(baseUrl, { lan: input.lan === true }).catch((error: unknown) => error instanceof LocalModelAuthError ? [] : Promise.reject(error));
  if (models.length > 256 || models.some((model) => !isSupportedLocalModelName(model))) throw new Error("Model names cannot contain whitespace, start or end with `/`, or contain `//`.");
  if (input.creator && input.slot) throw new Error("Use either --slot or --creator, not both.");
  const slots = input.creator ? [] : await listPersonalProviderSlots();
  const slot = input.slot ? slots.find((candidate) => candidate.id === input.slot) : slots.find((candidate) => candidate.lifecycle === "active" && candidate.provider === null);
  if (input.slot && !slot) throw new Error("The requested personal Provider slot is unavailable.");
  if (slot && (slot.lifecycle !== "active" || slot.provider !== null)) throw new Error("The selected personal Provider slot is not empty and active.");
  const name = (input.name ?? `${driver === "ollama" ? "Ollama" : "Local"}${models[0] ? `: ${models[0]}` : ""}`).slice(0, 128);
  // Without an empty personal slot the Provider counts against the Creator Plan Provider limit.
  const prepared = await prepareLocalProvider(slot ? { deviceId: device.deviceId, slotId: slot.id, name, models } : { deviceId: device.deviceId, source: "creator", name, models });
  if (!slot) log("Created as a Creator Provider. Pick these models when you create a Frely Agent; buyers call the Agent, and this device must stay online.\n");
  const kind = slot ? "personal" : "creator";
  const provider: LocalProviderBinding = {
    providerId: prepared.providerId, name, driver, baseUrl, providerBaseUrl: prepared.providerBaseUrl, models, createdAt: new Date().toISOString(), slot: kind, origin: input.origin ?? "cli",
    ...(input.maxConcurrent === undefined ? {} : { maxConcurrent: input.maxConcurrent }),
  };
  await saveLocalProvider(provider);
  const ready = await connectLocalProvider(provider, log, installService);
  return { ...ready, slot: kind, resumed: false };
}

/** Connects this device to the Device Relay so the Provider can be reached, and says what is still open on Frely. */
async function connectLocalProvider(provider: LocalProviderBinding, log: Log, installService: boolean): Promise<Omit<ShareLocalProviderResult, "slot" | "resumed">> {
  const auth = await requireLogin();
  const service = installService ? await installDeviceRelayService() : null;
  log(`Share: ${provider.providerId}\n`);
  if (provider.models.length > 0) log(`Models: ${provider.models.join(", ")}\n`);
  log(`Device Relay: ${service ? (service.active ? "running" : "installed") : "running"}\n`);
  const configureUrl = providerConfigureUrl(provider.providerId, auth.config.relayUrl);
  if (provider.models.length === 0) log(`${providerNeedsKeyHint(provider.providerId, auth.config.relayUrl)}\n`);
  else log(`Enable Provider ${provider.providerId} in Frely to call its models: ${configureUrl}\n`);
  log("Set a price and put the models in a Plan in Frely to sell them. This computer must stay online while others use them.\n");
  for (const line of await relayAllowanceLines(async () => (await fetchRelayUsage()).remainingBytes)) log(`${line}\n`);
  return { provider, configureUrl, ...(provider.models.length === 0 ? { needsKey: true as const } : {}) };
}
