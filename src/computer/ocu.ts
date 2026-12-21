import { execFile as execFileCallback } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { promisify } from "node:util";
import { computerDir } from "./state.js";

const execFile = promisify(execFileCallback);

/** Pinned open-computer-use release the CLI is built and tested against (plan computer-use D1/D7). */
export function pinnedOcuVersion(platform = process.platform): string {
  // The signed 1.1.7 Mac bundle is the reviewed upgrade; leave other shipped targets unchanged.
  return platform === "darwin" ? "1.1.7" : "0.3.6";
}
export const OCU_VERSION = pinnedOcuVersion();

/** Scoped upstream options. The app-agent proxy stays enabled: disabling it makes macOS attribute
 * TCC checks to the responsible (daemon) process instead of the Open Computer Use app, so doctor
 * and tool calls report missing permissions even after the user grants them to the app. */
export const MAC_OCU_SCOPED_ENV: Readonly<Record<string, string>> = Object.freeze({
  OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS: "0",
  OPEN_COMPUTER_USE_VIRTUAL_DISPLAY_ENABLED: "false",
  OPEN_COMPUTER_USE_VISUAL_CURSOR: "0",
  OPEN_COMPUTER_USE_IMAGE_FORMAT: "png",
});

export interface OcuTool { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }
export interface OcuContent { type: string; text?: string; data?: string; mimeType?: string; [key: string]: unknown }
export interface OcuResult { content: OcuContent[]; isError?: boolean }

/** The part of the open-computer-use MCP server the toolset depends on; tests substitute a fake. */
export interface OcuBackend {
  listTools(): Promise<OcuTool[]>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<OcuResult>;
  close(): Promise<void>;
}

export function managedOcuBinaryPath(version = OCU_VERSION, platform = process.platform, binRoot = join(computerDir(), "bin")): string {
  const dir = join(binRoot, version);
  if (platform === "darwin") return join(dir, "Open Computer Use.app", "Contents", "MacOS", "OpenComputerUse");
  return join(dir, platform === "win32" ? "open-computer-use.exe" : "open-computer-use");
}

export function ocuBinaryPath(): string {
  return process.env.FRELY_COMPUTER_BIN || managedOcuBinaryPath();
}

export class OcuNotInstalledError extends Error {
  constructor(path: string) {
    super(`The computer-use runtime is not installed (expected ${path}) and could not be installed automatically.`);
    this.name = "OcuNotInstalledError";
  }
}

/** Lazily started stdio client for the open-computer-use binary; restarts on the next call after it dies. */
export class StdioOcuBackend implements OcuBackend {
  private client: Client | undefined;
  private starting: Promise<Client> | undefined;

  private installing: Promise<string> | undefined;

  /** `install` fetches the pinned runtime when the binary is missing; one install serves every call waiting on it. */
  constructor(private readonly binary: string = ocuBinaryPath(), private readonly install?: () => Promise<unknown>) {}

  private async ensureInstalled(): Promise<string> {
    if (await access(this.binary).then(() => true, () => false)) return this.binary;
    if (!this.install) throw new OcuNotInstalledError(this.binary);
    this.installing ??= (async () => {
      const selected = await this.install!();
      const binary = typeof selected === "string" ? selected : this.binary;
      await access(binary).catch(() => { throw new OcuNotInstalledError(binary); });
      return binary;
    })().finally(() => { this.installing = undefined; });
    try { return await this.installing; } catch (error) {
      throw new Error(`Could not install the computer-use runtime: ${error instanceof Error ? error.message : "install failed"}`);
    }
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.starting ??= (async () => {
      const binary = await this.ensureInstalled();
      const transport = new StdioClientTransport({ command: binary, args: ["mcp"], stderr: "ignore",
        ...(process.platform === "darwin" ? { env: { ...MAC_OCU_SCOPED_ENV } } : {}),
      });
      const client = new Client({ name: "frely-cli-computer", version: "1" });
      client.onclose = () => { if (this.client === client) this.client = undefined; };
      await client.connect(transport);
      this.client = client;
      return client;
    })().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  async listTools(): Promise<OcuTool[]> {
    const result = await (await this.connect()).listTools();
    return result.tools as OcuTool[];
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<OcuResult> {
    const result = await (await this.connect()).callTool({ name, arguments: args }, undefined, { ...(signal ? { signal } : {}), timeout: 60_000 });
    return { content: (result.content ?? []) as OcuContent[], ...(result.isError ? { isError: true } : {}) };
  }

  async close(): Promise<void> {
    const client = this.client; this.client = undefined;
    await client?.close().catch(() => undefined);
  }
}

/** What open-computer-use prints when the OS has not yet granted it Accessibility or Screen Recording. */
export function needsPermissionText(text: string): boolean {
  return /permission is required|open-computer-use doctor/iu.test(text);
}

/**
 * Checks permissions with the upstream runtime. macOS uses a passive JSON probe; the explicit CLI owns the macOS guide.
 * The binary lives under the Frely data directory, not on PATH, so the bare command is never available to the user.
 */
export async function runOcuDoctor(binary: string = ocuBinaryPath()): Promise<string> {
  await access(binary).catch(() => { throw new OcuNotInstalledError(binary); });
  if (process.platform === "darwin") {
    // Permissions are granted to the app in ordinary OS settings; the probe must run through the
    // app-agent proxy so macOS attributes TCC to the app, not to this daemon process.
    const { stdout, stderr } = await execFile(binary, ["doctor", "--json"], {
      timeout: 15_000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...MAC_OCU_SCOPED_ENV },
    }).catch((error: { stdout?: string; stderr?: string; message?: string }) => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? error.message ?? "doctor failed" }));
    return `${stdout}${stderr}`.trim();
  }
  const { stdout, stderr } = await execFile(binary, ["doctor"], { timeout: 120_000, windowsHide: false }).catch((error: { stdout?: string; stderr?: string; message?: string }) => ({ stdout: error.stdout ?? "", stderr: error.stderr ?? error.message ?? "doctor failed" }));
  return `${stdout}${stderr}`.trim();
}
