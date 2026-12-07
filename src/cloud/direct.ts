import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { VERSION } from "../version.js";
import { hostname } from "node:os";
import { requireLogin, normalizeRelayUrl, readConfig } from "../auth.js";

export type DirectResult = { isError?: boolean; content?: unknown; structuredContent?: unknown; [key: string]: unknown };

export interface DirectTool {
  name: string;
  description?: string | undefined;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined } | undefined;
  _meta?: Record<string, unknown> | undefined;
}

export interface CloudReader {
  /** Every Cloud tool this login can call directly (everything the server shows this computer; a write needs the owner's approval of its group). */
  tools(): Promise<DirectTool[]>;
  call(name: string, args: Record<string, unknown>): Promise<DirectResult>;
  close(): Promise<void>;
}

/**
 * A Cloud MCP client that runs on this computer's `frely login` token alone — never on a controller connection. Reads need nothing more;
 * a write is limited by the groups the owner approved for this computer, and an unapproved one answers `permission_required` with a link.
 */
export async function openCloudReader(): Promise<CloudReader> {
  const { config, credential } = await requireLogin();
  if (credential.scheme !== "bearer") throw new Error("Run `frely login` again to renew this computer's login.");
  const origin = normalizeRelayUrl(config.relayUrl);
  const bearer = credential.value;
  // The login's client is shared by every computer of the account; naming this machine is what lets the server limit this computer by the groups
  // the owner approved for it (writes need an approval, reads do not). The server only labels it with the host name and never trusts it for access.
  const machineId = (await readConfig().catch(() => null))?.deviceId;
  const machine = typeof machineId === "string" && /^frd_local_[0-9a-f]{32}$/u.test(machineId) ? machineId : null;
  const host = hostname().replace(/[^A-Za-z0-9._ -]/gu, "").trim().slice(0, 40);
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${bearer}`);
      if (machine) { headers.set("x-frely-machine-id", machine); if (host) headers.set("x-frely-machine-name", host); }
      return fetch(input, { ...init, headers, redirect: "error" });
    },
    reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
  });
  const client = new Client({ name: "frely-cli", version: VERSION });
  try {
    await client.connect(transport as unknown as Transport);
  } catch (error) {
    await client.close().catch(() => undefined);
    if (error instanceof Error && error.message === "No Frely login is stored. Run `frely login`.") throw error;
    throw new Error(`Could not reach Frely Cloud: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    async tools() {
      const all: DirectTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor === undefined ? {} : { cursor });
        all.push(...(page.tools as DirectTool[]));
        cursor = page.nextCursor;
      } while (cursor && all.length < 1000);
      return all;
    },
    call: (name, args) => client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 }) as Promise<DirectResult>,
    close: () => client.close(),
  };
}
