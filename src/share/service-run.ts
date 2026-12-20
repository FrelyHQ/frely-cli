import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceFrpcConfigToml, type ServiceGrant, type ServiceShareRecord, type ServiceType } from "./service-config.js";
import { accountShareControl, type ShareControl } from "./control.js";
import type { ShareOrigin } from "./origin.js";
import { listAllShares, stopShareById, type ShareListRow, type ShareRegistryDeps } from "./share-registry.js";
import { accountServiceControl, type ServiceControl } from "./service-control.js";
import { listLocalServices, removeLocalService, saveLocalService, serviceTargetOf, type LocalService } from "./service-state.js";
import { isLoopbackTarget, parseServiceTarget, serviceTargetUrl, type ServiceTarget } from "./port-target.js";
import { ensureFrpc } from "./frpc.js";
import { modelShareArguments, parseModelShareArguments, shareModel, MODEL_SHARE_USAGE, type ModelShareDeps } from "./model-share.js";
import { ALLOWANCE_NOTE, remainingAllowanceLine } from "./allowance.js";
import { describeFrpcExit, spawnFrpcProcess, waitForTunnel, type FrpcProcess } from "./run.js";

const HEARTBEAT_MS = 30_000;
const HEARTBEAT_FAILURES = 3;
const POLL_MS = 10_000;
const RETRY_MIN_MS = 30_000;
const RETRY_MAX_MS = 10 * 60_000;

export { ALLOWANCE_NOTE };

export interface ServiceShareOptions { readonly type: ServiceType; readonly target: ServiceTarget; readonly label: string; readonly background: boolean; readonly json: boolean }

export function serviceUsage(): string {
  return [
    "frely service share --type mcp|a2a (--port <n> | --url <http(s)://host:port>) [--label <text>] [--background] [--json]",
    MODEL_SHARE_USAGE,
    "frely service list [--json]  (model, mcp, a2a, http and folder shares, pending approvals included)",
    "frely service stop <id|label>  (any share type; a model share prints where to disable it)",
    "frely service remove <id|label>  (unregisters an mcp/a2a service; http/folder shares are stopped and revoked)",
  ].join("\n");
}

export function parseServiceShareArguments(args: readonly string[]): ServiceShareOptions {
  let type: string | undefined, target: ServiceTarget | undefined, label: string | undefined;
  let background = false, json = false;
  const value = (i: number, arg: string, name: string): string => {
    const inline = arg.startsWith(`${name}=`) ? arg.slice(name.length + 1) : args[i + 1];
    if (inline === undefined || inline === "" || (!arg.includes("=") && inline.startsWith("-"))) throw new Error(`${name} needs a value.\n${serviceUsage()}`);
    return inline;
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const name = arg.split("=")[0]!;
    if (name === "--type") { type = value(i, arg, name); if (!arg.includes("=")) i++; }
    else if (name === "--port") {
      const text = value(i, arg, name); if (!arg.includes("=")) i++;
      if (!/^\d+$/u.test(text) || Number(text) < 1 || Number(text) > 65535) throw new Error("--port must be a port number from 1 to 65535 on this computer (127.0.0.1).");
      if (target !== undefined) throw new Error("Use either --port or --url, not both.");
      target = parseServiceTarget(Number(text));
    } else if (name === "--url") {
      const text = value(i, arg, name); if (!arg.includes("=")) i++;
      if (target !== undefined) throw new Error("Use either --port or --url, not both.");
      target = parseServiceTarget(text);
    } else if (name === "--label") { label = value(i, arg, name); if (!arg.includes("=")) i++; }
    else if (arg === "--background") background = true;
    else if (arg === "--json") json = true;
    else throw new Error(`${arg.startsWith("-") ? "Unknown option" : "Unexpected argument"} ${arg}.\n${serviceUsage()}`);
  }
  if (type !== "mcp" && type !== "a2a") throw new Error(`--type must be mcp or a2a.\n${serviceUsage()}`);
  if (target === undefined) throw new Error(`--port or --url is required.\n${serviceUsage()}`);
  const text = (label ?? `local-${type}`).trim();
  if (text.length < 1 || text.length > 60 || /[\u0000-\u001f\u007f]/u.test(text)) throw new Error("--label must be 1 to 60 characters.");
  return { type, target, label: text, background, json };
}

export interface ServiceSessionDeps {
  readonly control: ServiceControl;
  readonly ensureFrpc: () => Promise<string>;
  readonly spawnFrpc: (binary: string, configPath: string) => FrpcProcess;
  readonly write: (text: string) => void;
  readonly signal: AbortSignal;
  readonly heartbeatMs?: number;
  readonly configLifetimeMs?: number;
  /** Called once the session is up, with the grant (for the allowance line). */
  readonly onGrant?: (grant: ServiceGrant) => void;
}

/** One session of one service: ask Frely for it, run frpc on it, heartbeat, and revoke when it ends. Returns why it ended. */
export async function runServiceSession(service: Pick<LocalService, "serviceShareId" | "port" | "host" | "protocol">, deps: ServiceSessionDeps): Promise<{ reason: string; stopped: boolean }> {
  const binary = await deps.ensureFrpc();
  const grant = await deps.control.session(service.serviceShareId);
  let directory: string | undefined, frpc: FrpcProcess | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined, expiry: ReturnType<typeof setTimeout> | undefined, configTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "frely-service-"));
    await chmod(directory, 0o700).catch(() => undefined);
    const configPath = join(directory, "frpc.toml");
    await writeFile(configPath, serviceFrpcConfigToml(grant, serviceTargetOf(service)), { mode: 0o600 });
    frpc = deps.spawnFrpc(binary, configPath);
    configTimer = setTimeout(() => { void rm(configPath, { force: true }).catch(() => undefined); }, deps.configLifetimeMs ?? 3000);
    const up = await waitForTunnel(frpc);
    if (!up.ok) return { reason: up.reason, stopped: false };
    deps.onGrant?.(grant);
    let stoppedByUser = false;
    const reason = await new Promise<string>((resolve) => {
      let failures = 0;
      const stop = (text: string) => resolve(text);
      if (deps.signal.aborted) stop("Stopped.");
      deps.signal.addEventListener("abort", () => { stoppedByUser = true; stop("Stopped."); }, { once: true });
      void frpc!.done.then(({ code, stderr }) => stop(describeFrpcExit(code, stderr)));
      expiry = setTimeout(() => stop("The session expired."), Math.max(0, Date.parse(grant.expiresAt) - Date.now()));
      heartbeat = setInterval(() => {
        void deps.control.heartbeat(grant.id).then((status) => {
          failures = 0;
          if (!status.active) stop(describeEnd(status.reason));
        }, () => { failures += 1; if (failures >= HEARTBEAT_FAILURES) stop("Frely could not be reached."); });
      }, deps.heartbeatMs ?? HEARTBEAT_MS);
    });
    return { reason, stopped: stoppedByUser };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (expiry) clearTimeout(expiry);
    if (configTimer) clearTimeout(configTimer);
    frpc?.kill();
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    await deps.control.revoke(grant.id).catch(() => undefined);
  }
}

function describeEnd(reason: string | undefined): string {
  if (reason === "quota_exhausted") return "This week's relay allowance is used up; it renews on Monday (UTC).";
  if (reason === "expired") return "The session expired.";
  if (reason === "service_removed") return "The service was removed.";
  return `Frely ended this session (${reason ?? "revoked"}).`;
}

export function allowanceLines(grant: ServiceGrant): string[] {
  return [remainingAllowanceLine(grant.remainingBytes), ALLOWANCE_NOTE];
}

/** Keeps one service connected until aborted: when a session ends for any reason but a stop, ask for a new one after a growing pause. */
export async function keepServiceConnected(service: Pick<LocalService, "serviceShareId" | "port" | "host" | "protocol" | "label">, deps: ServiceSessionDeps, sleep: (ms: number, signal: AbortSignal) => Promise<void> = abortableSleep): Promise<void> {
  let pause = RETRY_MIN_MS;
  while (!deps.signal.aborted) {
    const started = Date.now();
    try {
      const { reason } = await runServiceSession(service, deps);
      if (deps.signal.aborted) return;
      deps.write(`Service ${service.label}: ${reason}\n`);
    } catch (error) {
      if (deps.signal.aborted) return;
      deps.write(`Service ${service.label}: ${error instanceof Error ? error.message : String(error)}\n`);
    }
    pause = Date.now() - started > 60_000 ? RETRY_MIN_MS : Math.min(pause * 2, RETRY_MAX_MS);
    await sleep(pause, deps.signal);
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Runs inside the device daemon: every service saved with `background` stays connected; a stop or removal in the state file ends it within seconds. */
export async function superviseServices(options: { signal: AbortSignal; log: (text: string) => void; pollMs?: number; control?: () => Promise<ServiceControl>; session?: Partial<ServiceSessionDeps> }): Promise<void> {
  const running = new Map<string, { abort: AbortController; done: Promise<void> }>();
  let control: ServiceControl | undefined;
  const reconcile = async () => {
    const wanted = (await listLocalServices().catch(() => [])).filter((service) => service.background);
    for (const [id, entry] of running) {
      const current = wanted.find((service) => service.serviceShareId === id);
      if (!current || serviceTargetUrl(serviceTargetOf(current)) !== (entry as { target?: string }).target) { entry.abort.abort(); await entry.done; running.delete(id); }
    }
    for (const service of wanted) {
      if (running.has(service.serviceShareId)) continue;
      try { control ??= await (options.control ?? accountServiceControl)(); } catch (error) { options.log(`Services: ${error instanceof Error ? error.message : String(error)}`); return; }
      const abort = new AbortController();
      const onParent = () => abort.abort();
      options.signal.addEventListener("abort", onParent, { once: true });
      const done = keepServiceConnected(service, {
        control, ensureFrpc: () => ensureFrpc({ log: () => undefined }), spawnFrpc: spawnFrpcProcess, write: (text) => options.log(text.trimEnd()), signal: abort.signal,
        onGrant: (grant) => options.log(`Service ${service.label} connected. ${allowanceLines(grant).join(" ")}`), ...options.session,
      }).finally(() => options.signal.removeEventListener("abort", onParent));
      running.set(service.serviceShareId, Object.assign({ abort, done }, { target: serviceTargetUrl(serviceTargetOf(service)) }));
    }
  };
  while (!options.signal.aborted) {
    await reconcile();
    await abortableSleep(options.pollMs ?? POLL_MS, options.signal);
  }
  for (const entry of running.values()) entry.abort.abort();
  await Promise.all([...running.values()].map((entry) => entry.done));
}

export interface ServiceCommandIo { readonly write: (text: string) => void }
export interface ServiceCommandDeps {
  readonly control: () => Promise<ServiceControl>;
  readonly probe: (target: ServiceTarget) => Promise<boolean>;
  readonly ensureFrpc: () => Promise<string>;
  readonly spawnFrpc: (binary: string, configPath: string) => FrpcProcess;
  readonly signal: AbortSignal;
  /** Installs / restarts the background service so it picks the service up. */
  readonly installDaemon: () => Promise<void>;
  /** Model shares (`frely service share model`): the sharing, the owner's confirmation of a network address and the key from stdin. */
  readonly model?: ModelShareDeps;
  /** http/folder sessions, for stopping those shares from `service stop`. */
  readonly shareControl?: () => Promise<ShareControl>;
  /** Test seams for the unified share list (model Providers and their configure URLs). */
  readonly registry?: ShareRegistryDeps;
}

export async function runServiceCommand(args: readonly string[], io: ServiceCommandIo, deps: ServiceCommandDeps): Promise<number> {
  const [action, ...rest] = args;
  if (action === undefined || action === "help" || action === "--help") { io.write(`Usage:\n${serviceUsage().split("\n").map((line) => `  ${line}`).join("\n")}\n`); return 0; }
  if (action === "share") {
    const model = modelShareArguments(rest);
    if (model !== undefined) {
      if (!deps.model) throw new Error("Model sharing is not available here.");
      return shareModel(parseModelShareArguments(model), io, deps.model);
    }
    return shareService(parseServiceShareArguments(rest), io, deps);
  }
  if (action === "list") {
    if (rest.some((arg) => arg !== "--json")) throw new Error(`Usage: frely service list [--json]`);
    const rows = await listServiceRows(deps);
    if (rest.includes("--json")) io.write(`${JSON.stringify({ services: rows }, null, 2)}\n`);
    else if (rows.length === 0) io.write("No shares on this computer.\n");
    else for (const row of rows) io.write(`${row.id}  ${row.type}  ${row.label ?? row.target ?? ""}  ${row.status}${row.origin ? `  origin=${row.origin}` : ""}${row.onThisComputer === false ? "  other device" : row.background ? "  background" : ""}${row.url ? `  ${row.url}` : ""}${row.approvalUrl ? `  approve: ${row.approvalUrl}` : ""}\n`);
    return 0;
  }
  if (action === "stop" || action === "remove") {
    if (rest.length !== 1 || rest[0]!.startsWith("-")) throw new Error(`Usage: frely service ${action} <id|label>`);
    const row = await findShareRow(rest[0]!, deps);
    if (action === "remove" && (row.type === "mcp" || row.type === "a2a")) {
      const service = (await listLocalServices()).find((candidate) => candidate.serviceShareId === row.id);
      if (!service) throw new Error(`No service "${rest[0]}" on this computer. Run frely service list.`);
      await (await deps.control()).remove(service.serviceShareId);
      await removeLocalService(service.serviceShareId);
      io.write(`Removed ${service.label}. Products that pointed at it answer as unreachable.\n`);
      return 0;
    }
    if (action === "remove" && row.type === "model") {
      throw new Error(`A shared model is a Frely Provider and is not removed here. Disable or delete it on its Frely page${row.configureUrl ? `: ${row.configureUrl}` : ""}.`);
    }
    const result = await stopShareById(row.id, { ...deps.registry, shareControl: deps.shareControl ?? accountShareControl });
    io.write(`${result.status === "not_stopped" ? "Not stopped" : result.status === "cancelled" ? "Cancelled" : result.status === "already_ended" ? "Already ended" : "Stopped"} ${result.label ?? result.id} (${result.type}). ${result.note}${result.configureUrl ? ` ${result.configureUrl}` : ""}\n`);
    return 0;
  }
  throw new Error(`Unknown service command ${action}.\n${serviceUsage()}`);
}

type ServiceListRow = Omit<ShareListRow, "origin"> & { origin?: ShareListRow["origin"]; onThisComputer?: boolean };

/**
 * `frely service list`: every share type on this computer from the unified registry, plus MCP/A2A services registered to another device
 * (as before). A Frely list failure does not hide the local shares.
 */
async function listServiceRows(deps: ServiceCommandDeps): Promise<ServiceListRow[]> {
  const local = await listAllShares(undefined, deps.registry);
  const rows: ServiceListRow[] = local.map((row) => ({ ...row, onThisComputer: true }));
  try {
    const remote = await (await deps.control()).list();
    for (const item of remote) {
      if (rows.some((row) => row.id === item.id)) continue;
      rows.push({ id: item.id, type: item.type, label: item.label, status: "active", onThisComputer: false, background: false });
    }
  } catch { /* offline or signed out: the local shares above are still the answer */ }
  return rows;
}

async function findShareRow(selector: string, deps: ServiceCommandDeps): Promise<ServiceListRow> {
  const rows = await listServiceRows(deps);
  const byId = rows.filter((row) => row.id === selector);
  const matches = byId.length ? byId : rows.filter((row) => row.label === selector);
  if (matches.length !== 1) throw new Error(matches.length === 0 ? `No service or share "${selector}" on this computer. Run frely service list.` : `More than one share is called "${selector}"; use its id.`);
  return matches[0]!;
}

/**
 * Registers a service with Frely and remembers where it listens. The caller has already had the target confirmed (the owner at the terminal, or on the web);
 * this is the one place a port share of type mcp or a2a is created, from the command and from the web page alike. An agent-proposed
 * registration is confirmed through `services.register` instead and lands here through `saveRegisteredServiceShare` with its record.
 */
export async function registerServiceShare(input: { type: ServiceType; label: string; target: ServiceTarget; background: boolean; origin?: ShareOrigin }, control: ServiceControl): Promise<{ record: ServiceShareRecord; service: LocalService }> {
  const record = await control.register({ type: input.type, label: input.label });
  const service = await saveRegisteredServiceShare(input, record);
  return { record, service };
}

/** Remembers where a registered service listens, exactly as `registerServiceShare` does after registering; the one place a local service record is built. */
export async function saveRegisteredServiceShare(input: { type: ServiceType; label: string; target: ServiceTarget; background: boolean; origin?: ShareOrigin }, record: ServiceShareRecord): Promise<LocalService> {
  const existing = (await listLocalServices()).find((service) => service.serviceShareId === record.id);
  const service: LocalService = {
    serviceShareId: record.id, type: record.type, label: record.label, port: input.target.port, createdAt: existing?.createdAt || record.createdAt || new Date().toISOString(), background: input.background,
    ...(input.target.host === "127.0.0.1" ? {} : { host: input.target.host }), ...(input.target.protocol === "http" ? {} : { protocol: input.target.protocol }),
    origin: input.origin ?? existing?.origin ?? "cli",
  };
  if (existing?.background && !input.background) throw new Error(`${record.label} is already kept connected by the background service. Run \`frely service stop ${record.id}\` first, or share it again with --background.`);
  await saveLocalService(service);
  return service;
}

async function shareService(options: ServiceShareOptions, io: ServiceCommandIo, deps: ServiceCommandDeps): Promise<number> {
  const say = (text: string) => { if (!options.json) io.write(text); };
  const where = serviceTargetUrl(options.target);
  if (!isLoopbackTarget(options.target)) {
    if (!deps.model) throw new Error("This address must be confirmed by the owner at a terminal.");
    await deps.model.confirmLan(where);
  }
  if (!(await deps.probe(options.target))) throw new Error(`Nothing is listening on ${where}. Start your ${options.type.toUpperCase()} service first.`);
  const control = await deps.control();
  const { record, service } = await registerServiceShare({ type: options.type, label: options.label, target: options.target, background: options.background, origin: "cli" }, control);
  if (options.background) {
    await deps.installDaemon();
    if (options.json) io.write(`${JSON.stringify({ serviceShareId: record.id, type: record.type, label: record.label, background: true })}\n`);
    else io.write(`Service ${record.id} (${record.type}, ${record.label}) is kept connected by the background service. It is not a public link: only Frely can reach it. ${ALLOWANCE_NOTE}\n`);
    return 0;
  }
  const outcome = await runServiceSession(service, {
    control, ensureFrpc: deps.ensureFrpc, spawnFrpc: deps.spawnFrpc, write: io.write, signal: deps.signal,
    onGrant: (grant) => {
      if (options.json) { io.write(`${JSON.stringify({ serviceShareId: record.id, type: record.type, label: record.label, sessionId: grant.id, expiresAt: grant.expiresAt, remainingBytes: grant.remainingBytes })}\n`); return; }
      say(`Sharing ${record.type.toUpperCase()} service ${record.id} (${record.label}) from ${where}. There is no public link; only Frely can reach it.\n`);
      for (const line of allowanceLines(grant)) say(`${line}\n`);
      say(`Expires ${grant.expiresAt}; run again to renew, or use --background to keep it connected. Press Ctrl+C to stop.\n`);
    },
  });
  say(`\n${outcome.reason}\n`);
  return outcome.stopped ? 0 : 1;
}
