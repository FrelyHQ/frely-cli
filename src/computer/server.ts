import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "../version.js";
import { COMPUTER_MCP_NAME, computerLocallyVetoed } from "./builtin.js";
import { runOcuDoctor, StdioOcuBackend } from "./ocu.js";
import { ComputerToolset } from "./toolset.js";
import { fetchLockedUseStatus, lockedUseBlocker, lockedUseLeaseReady, prepareLockedUseLease, probeLockedUseLease, screenLocked, screenLockedSince, type LockedUseStatus } from "./locked-use.js";
import { CuaBackend, discoverCua } from "./cua.js";
import { RoutingBackend } from "./routing-backend.js";
import { ScreensaverGuard } from "./screensaver-guard.js";
import type { DriverStatus } from "./driver-router.js";
import { describeOcuRuntime, ensureExternalOcuBinary, resolveExternalOcuBinary } from "./external.js";

export { COMPUTER_MCP_NAME };

/** The local key of the two-key rule: computer use is on unless `frely link computer off` vetoed it; checked on every list and call. */
export async function computerLocallyEnabled(): Promise<boolean> {
  return !(await computerLocallyVetoed());
}

/**
 * External-driver routing: Cua and OCU are both independently installed by
 * the owner; Frely only discovers, verifies and routes under the one
 * computer surface (unlocked -> Cua, locked -> OCU Locked Use). Neither
 * driver is downloaded, installed or updated by Frely, and there is no
 * managed fallback: a missing driver is an install-guidance error from
 * the router. Owner enablement of the computer surface itself is the
 * two-key rule checked by the toolset.
 */
export function createRoutingBackend(): RoutingBackend {
  const ocu = new StdioOcuBackend(() => ensureExternalOcuBinary());
  let cuaBackend: CuaBackend | undefined;
  let leaseCache: { at: number; status: LockedUseStatus | null } | undefined;
  const lockedUseStatus = async (binary: string | undefined): Promise<LockedUseStatus | null> => {
    if (!binary) return null;
    if (leaseCache && Date.now() - leaseCache.at < 5_000) return leaseCache.status;
    const status = await fetchLockedUseStatus(binary).catch(() => null);
    leaseCache = { at: Date.now(), status };
    return status;
  };
  const routing = new RoutingBackend({
    ocu,
    discover: async () => {
      const [cua, runtime] = await Promise.all([
        discoverCua({ enabled: true }).catch((): DriverStatus => ({ driver: "cua", installed: false, enabled: true, permissions: {} })),
        describeOcuRuntime().catch(() => null),
      ]);
      if (cua.installed && cua.binary && !cuaBackend) {
        cuaBackend = new CuaBackend(cua.binary);
        routing.setBackend("cua", cuaBackend);
      }
      const lease = await lockedUseStatus(runtime?.binary);
      // Component-complete stays lease-ready even when a failed lease probe folded
      // available=false: dispatching is what starts the fresh lease (restart + prepare +
      // bounded retry in the toolset). Pre-blocking here made one old failure intercept
      // every locked call forever (td_1b7839d1). See lockedUseLeaseReady.
      const leaseReady = lease ? lockedUseLeaseReady(lease) : undefined;
      const ocuStatus: DriverStatus = {
        driver: "ocu",
        installed: runtime?.installed ?? false,
        ...(runtime && runtime.version !== "unknown" ? { version: runtime.version } : {}),
        enabled: true,
        permissions: {},
        ...(runtime?.binary ? { binary: runtime.binary } : {}),
        ...(leaseReady !== undefined ? { lockedUseReady: leaseReady } : {}),
        ...(lease && !leaseReady
          ? { lockedUseDetail: lockedUseBlocker(lease) ?? lease.blockers[0] ?? `stage=${lease.stage}, enabled=${lease.enabled}, broker=${lease.brokerInstalled}, plugin=${lease.pluginInstalled}, clientApproved=${lease.clientApproved}` }
          : {}),
      };
      return { cua, ocu: ocuStatus };
    },
    lockState: async () => {
      const locked = await screenLocked().catch(() => null);
      return locked === null ? "unknown" : locked ? "locked" : "unlocked";
    },
  });
  return routing;
}

/** Drivers are externally installed and discovered per call, so installing one needs no restart. */
export function createComputerToolset(): ComputerToolset {
  return new ComputerToolset({
    backend: process.platform === "darwin" ? createRoutingBackend() : new StdioOcuBackend(() => ensureExternalOcuBinary()),
    isLocallyEnabled: computerLocallyEnabled,
    enforceReviewedArguments: process.platform === "darwin",
    ...(process.platform === "darwin"
      ? { prepareLockedUse: () => prepareLockedUseLease(), lockedUseProbe: () => probeLockedUseLease(), lockedUseLockedSince: () => screenLockedSince() }
      : { runDoctor: async () => {
          const binary = await resolveExternalOcuBinary();
          if (binary) await runOcuDoctor(binary);
        } }),
  });
}

/** MCP server over the guarded toolset. Local MCP forwarding starts it as a stdio server (`frely link computer mcp`). */
export function createComputerMcpServer(toolset: ComputerToolset): Server {
  const server = new Server({ name: "frely-computer", version: VERSION }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await toolset.listTools() }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const result = await toolset.call(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>, extra.signal);
    return { content: result.content, ...(result.isError ? { isError: true } : {}) } as { content: { type: "text"; text: string }[]; isError?: boolean };
  });
  server.onclose = () => { void toolset.close(); };
  return server;
}

export async function runComputerMcpServer(transport: Transport = new StdioServerTransport(), toolset: ComputerToolset = createComputerToolset()): Promise<void> {
  // Screensaver scheme (not caffeinate -d always-on): block idle system sleep
  // during the task window, let the black saver take the display at the idle
  // timeout, prepare the OCU lease on lock, re-arm after manual unlock.
  const guard = process.platform === "darwin"
    ? new ScreensaverGuard({
        probeLocked: () => screenLocked().catch(() => null),
        prepareLockedUse: () => prepareLockedUseLease(),
      })
    : undefined;
  guard?.start();
  try {
    await createComputerMcpServer(toolset).connect(transport);
  } finally {
    guard?.stop();
  }
}
