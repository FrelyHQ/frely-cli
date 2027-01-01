import { DEFAULT_LOCAL_MODEL_URLS, fetchLocalModelIds, LocalModelAuthError, probeLocalEndpoints } from "./local.js";
import { shareLocalProvider } from "./share.js";
import { isSupportedLocalModelName, listLocalProviders, normalizeLocalOpenAiBaseUrl, normalizeLoopbackOpenAiBaseUrl } from "./state.js";
import { readConfig } from "../auth.js";
import type { ShareOrigin } from "../share/origin.js";

/** The daemon's side of `port_share` type=model: it probes and shares from the daemon process, never from the command sandbox. */
export interface LocalModelsHub {
  /** `confirmed`: the owner confirmed `url` on the Frely web page, so it may be any address this computer can reach; otherwise only loopback is probed. */
  list(url: string | undefined, signal: AbortSignal, options?: { confirmed?: boolean }): Promise<unknown>;
  share(input: { url: string; models?: string[]; name?: string; creator?: boolean; slot?: string; confirmed?: boolean; origin?: ShareOrigin }, signal: AbortSignal): Promise<unknown>;
}

const PROBE_TIMEOUT_MS = 2_000;
const MAX_LISTED_MODELS = 256;

/** What the tool says when an endpoint wants an API key: the key is set on Frely's web page, never passed through this tool. */
export function authRequiredHint(url: string): string {
  return `${url} needs an API key. Share it (frely service share model --url ${url} or port_share type=model action=share), then set the key on Frely's Providers page; it never goes through this tool.`;
}

export const SHARE_NOTICE = "Uses one personal Provider slot; without a free slot it counts against the Creator Plan Provider limit.";

/** The call name a shared model gets: the model id, or its last `/` segment for ids such as `org/model`; mirrors the platform's self-use names. */
export function localCallName(modelId: string): string | null {
  const name = modelId.slice(modelId.lastIndexOf("/") + 1);
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(name) ? name : null;
}

export interface LocalModelsHubOptions {
  /** The signed-in user's Frely username, when known; the account profile the CLI reads does not carry one today. */
  username?: () => Promise<string | null>;
  /** The share itself; the CLI's own `shareLocalProvider` unless a test replaces it. */
  share?: typeof shareLocalProvider;
}

export function createLocalModelsHub(options: LocalModelsHubOptions = {}): LocalModelsHub {
  return {
    async list(url, signal, listOptions = {}) {
      const shared = (await listLocalProviders()).filter((provider) => !provider.localOnly).map((provider) => ({ providerId: provider.providerId, name: provider.name, url: provider.baseUrl, models: provider.models, origin: provider.origin ?? "cli", ...(provider.pending ? { pending: true } : {}) }));
      if (url) {
        const confirmed = listOptions.confirmed === true;
        const normalized = confirmed ? normalizeLocalOpenAiBaseUrl(url) : normalizeLoopbackOpenAiBaseUrl(url);
        try {
          return { servers: [{ url: normalized, models: (await fetchLocalModelIds(normalized, PROBE_TIMEOUT_MS, { lan: confirmed })).slice(0, MAX_LISTED_MODELS) }], shared };
        } catch (error) {
          if (error instanceof LocalModelAuthError) return { servers: [{ url: normalized, authRequired: true, hint: authRequiredHint(normalized) }], shared };
          throw error;
        }
      }
      const urls = [...new Set([...DEFAULT_LOCAL_MODEL_URLS, ...shared.map((provider) => provider.url)])];
      const servers = (await probeLocalEndpoints(urls, PROBE_TIMEOUT_MS, signal)).map((probe) => probe.authRequired ? { url: probe.url, authRequired: true, hint: authRequiredHint(probe.url) } : probe);
      return { servers, shared };
    },
    async share(input, signal) {
      signal.throwIfAborted();
      const invalid = input.models?.find((model) => !isSupportedLocalModelName(model));
      if (invalid !== undefined) throw new Error(`Model name "${invalid}" is not supported: no whitespace, no leading or trailing "/", no "//".`);
      const result = await (options.share ?? shareLocalProvider)({ driver: "openai-compatible", url: input.url, ...(input.models?.length ? { models: input.models } : {}), ...(input.name ? { name: input.name } : {}), ...(input.creator ? { creator: true } : {}), ...(input.slot ? { slot: input.slot } : {}), ...(input.confirmed ? { lan: true } : {}), installService: false, origin: input.origin ?? "agent" }, () => undefined);
      if (result.needsKey) {
        // The server wants an API key: the Provider is prepared without models, and the key is set on Frely's web page (never through this tool).
        return { providerId: result.provider.providerId, slot: result.slot, models: [], ...(result.resumed ? { resumed: true } : {}), needsKey: true, configureUrl: result.configureUrl, notice: SHARE_NOTICE };
      }
      const username = await (options.username ?? configUsername)().catch(() => null);
      const callNames = username ? [...new Set(result.provider.models.flatMap((model) => localCallName(model) ?? []))].map((name) => `${username}/${name}`) : null;
      return {
        providerId: result.provider.providerId, slot: result.slot, models: result.provider.models, ...(result.resumed ? { resumed: true } : {}),
        // The Provider starts disabled like any Provider: the owner enables it on this page, after which the call names answer.
        configureUrl: result.configureUrl,
        ...(callNames ? { callNames } : { note: "The call names are <your Frely username>/<model>; call models action=list (look for local: true) to find them." }),
        notice: SHARE_NOTICE,
      };
    },
  };
}

async function configUsername(): Promise<string | null> {
  return (await readConfig()).user.username ?? null;
}
