import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { VERSION } from "../version.js";
import { COMPUTER_MCP_NAME, computerLocallyVetoed } from "./builtin.js";
import { ocuBinaryPath, runOcuDoctor, StdioOcuBackend } from "./ocu.js";
import { ensureReachableOcuRuntime, reachableOcuBinary } from "./managed-upgrade.js";
import { ComputerToolset } from "./toolset.js";
import { prepareLockedUseLease, probeLockedUseLease, screenLocked } from "./locked-use.js";
import { CuaBackend, discoverCua } from "./cua.js";
import { RoutingBackend } from "./routing-backend.js";
import type { DriverStatus } from "./driver-router.js";
import { describeOcuRuntime } from "./external.js";

export { COMPUTER_MCP_NAME };

/** The local key of the two-key rule: computer use is on unless `frely link computer off` vetoed it; checked on every list and call. */
export async function computerLocallyEnabled(): Promise<boolean> {
  return !(await computerLocallyVetoed());
}

/**
 * External-driver routing: Cua and OCU are independently installed; Frely
 * discovers and routes under the one computer surface (unlocked -> Cua,
 * locked -> OCU Locked Use). The OCU managed runtime remains the fallback
 * install path when no external OCU is present. Owner enablement of the
 * computer surface itself is the two-key rule checked by the toolset.
 */
export function createRoutingBackend(): RoutingBackend {
  const ocu = new StdioOcuBackend(ocuBinaryPath(), ensureReachableOcuRuntime);
  let cuaBackend: CuaBackend | undefined;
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
      const ocuStatus: DriverStatus = {
        driver: "ocu",
        installed: runtime?.installed ?? false,
        ...(runtime && runtime.version !== "unknown" ? { version: runtime.version } : {}),
        enabled: true,
        permissions: {},
        ...(runtime ? { binary: runtime.binary } : {}),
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

/** The runtime is installed on first use (pinned download, checksum verified), so turning computer use on from the web is enough. */
export function createComputerToolset(): ComputerToolset {
  return new ComputerToolset({
    backend: process.platform === "darwin" ? createRoutingBackend() : new StdioOcuBackend(ocuBinaryPath(), ensureReachableOcuRuntime),
    isLocallyEnabled: computerLocallyEnabled,
    enforceReviewedArguments: process.platform === "darwin",
    ...(process.platform === "darwin"
      ? { prepareLockedUse: () => prepareLockedUseLease(), lockedUseProbe: () => probeLockedUseLease() }
      : { runDoctor: async () => runOcuDoctor(await reachableOcuBinary() ?? undefined) }),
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
