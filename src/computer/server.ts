import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "../version.js";
import { COMPUTER_MCP_NAME, computerLocallyVetoed } from "./builtin.js";
import { parseOcuDoctorPermissions, runOcuDoctor, StdioOcuBackend } from "./ocu.js";
import { ComputerToolset } from "./toolset.js";
import { fetchLockedUseStatus, lockedUseReadiness, prepareLockedUseLease, probeLockedUseLease, screenLocked, screenLockedSince } from "./locked-use.js";
import { CuaBackend, discoverCua } from "./cua.js";
import { RoutingBackend } from "./routing-backend.js";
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
  // OCU permission + Locked Use probes are execs (~20ms + ~150ms on
  // wyatt-mbp); discovery runs per call, so cache them briefly. A stale
  // ready=true across a lock transition only costs one dispatched call,
  // whose lease guidance still surfaces from the toolset.
  let ocuProbe: { binary: string; at: number; permissions: DriverStatus["permissions"]; lockedUse: DriverStatus["lockedUse"] } | undefined;
  const probeOcu = async (binary: string) => {
    if (ocuProbe && ocuProbe.binary === binary && Date.now() - ocuProbe.at < 10_000) return ocuProbe;
    const [doctor, lockedUseStatus] = await Promise.all([
      runOcuDoctor(binary).catch(() => ""),
      fetchLockedUseStatus(binary).catch(() => null),
    ]);
    ocuProbe = {
      binary, at: Date.now(),
      permissions: parseOcuDoctorPermissions(doctor),
      lockedUse: lockedUseReadiness(lockedUseStatus),
    };
    return ocuProbe;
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
      const probe = runtime?.installed && runtime.binary
        ? await probeOcu(runtime.binary).catch(() => undefined)
        : undefined;
      const ocuStatus: DriverStatus = {
        driver: "ocu",
        installed: runtime?.installed ?? false,
        ...(runtime && runtime.version !== "unknown" ? { version: runtime.version } : {}),
        enabled: true,
        permissions: probe?.permissions ?? {},
        ...(probe?.lockedUse ? { lockedUse: probe.lockedUse } : {}),
        ...(runtime?.binary ? { binary: runtime.binary } : {}),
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
  await createComputerMcpServer(toolset).connect(transport);
}
