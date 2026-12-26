import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { promisify } from "node:util";
import { applicationsDir, type ManagedAppSpec } from "./applications.js";
import { computerDir, ocuApplicationsReceiptPath, readRuntimeChoiceSync } from "./state.js";

const execFile = promisify(execFileCallback);

/** Pinned open-computer-use release the CLI is built and tested against (plan computer-use D1/D7). */
export function pinnedOcuVersion(platform = process.platform): string {
  // The signed 1.1.7 Mac bundle is the reviewed upgrade; leave other shipped targets unchanged.
  return platform === "darwin" ? "1.1.7" : "0.3.6";
}
export const OCU_VERSION = pinnedOcuVersion();

/** Identity of the genuine upstream macOS bundle; an external copy must match both to be reused. */
export const OCU_MAC_BUNDLE_ID = "com.ifuryst.opencomputeruse";
export const OCU_MAC_TEAM_ID = "J9P29FA5BX";

/**
 * sha256 of the managed binary per release/platform, from the checksum-pinned tarballs. Verified
 * before every launch of a managed copy, so a replaced or corrupted binary is never run silently.
 */
export const OCU_BINARY_SHA256: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  "1.1.7": {
    "darwin-arm64": "1ec3b8e2879000f21a0082dab83ee5cb5d12ecbc638ccde8f0434cada9016d81",
    "darwin-x64": "1ec3b8e2879000f21a0082dab83ee5cb5d12ecbc638ccde8f0434cada9016d81",
  },
  "0.3.6": {
    "darwin-arm64": "abe51795827df19404de662beb69f5bc6262a1d1fdf35bab99f9978476678a58",
    "darwin-x64": "abe51795827df19404de662beb69f5bc6262a1d1fdf35bab99f9978476678a58",
    "linux-x64": "1e8d4cff6e6d96a5174d83934dc5b6eb11c4ccb9de794ad55c3e25dd070f5b6c",
    "linux-arm64": "3f1fe9878c7f3341e4595e088f331e9da109c492733de8a01e8cce1c3b302794",
    "win32-x64": "4c70eb1ed8c3fb77e4b8f7c8a89e4ed1ddaa475ff5a8f7c987493bc8b71b82b9",
    "win32-arm64": "5534a0f21f50d2fcccb91b29fc8540b45fa1e2a4a1c81b8e30e204b0dc1c9fc5",
  },
});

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
  /** Drops the upstream process so the next call starts a fresh one. Upstream Locked Use
   * state (awaitingManualUnlock) can survive a manual unlock+relock inside the long-lived
   * MCP process (observed 2026-12-25: fresh lock, instant unavailable, no new lease log);
   * restarting is the only cli-side reset. */
  restart?(): Promise<void>;
}

export const OCU_APP_NAME = "Open Computer Use.app";
export const OCU_BINARY_RELATIVE = join("Contents", "MacOS", "OpenComputerUse");

/** The checksum-pinned cache copy: verified source and rollback, kept under Frely's config directory. */
export function managedOcuBinaryPath(version = OCU_VERSION, platform = process.platform, binRoot = join(computerDir(), "bin")): string {
  const dir = join(binRoot, version);
  if (platform === "darwin") return join(dir, OCU_APP_NAME, OCU_BINARY_RELATIVE);
  return join(dir, platform === "win32" ? "open-computer-use.exe" : "open-computer-use");
}
export function managedOcuAppPath(version = OCU_VERSION, binRoot = join(computerDir(), "bin")): string {
  return join(binRoot, version, OCU_APP_NAME);
}
/** The real bundle Frely runs on macOS: ~/Applications, where the owner can see and delete it. */
export function applicationsOcuAppPath(home: string = homedir()): string {
  return join(applicationsDir(home), OCU_APP_NAME);
}
export function applicationsOcuBinaryPath(home: string = homedir()): string {
  return join(applicationsOcuAppPath(home), OCU_BINARY_RELATIVE);
}

async function ocuBinaryHashMatches(appPath: string, version: string, arch: string): Promise<boolean> {
  const expected = OCU_BINARY_SHA256[version]?.[`darwin-${arch}`];
  if (!expected) return false;
  const bytes = await readFile(join(appPath, OCU_BINARY_RELATIVE)).catch(() => null);
  return Boolean(bytes && createHash("sha256").update(bytes).digest("hex") === expected);
}

/** How the pinned cache bundle is published into ~/Applications (see applications.ts). */
export function ocuManagedAppSpec(options: { version?: string; binRoot?: string; cacheAppPath?: string; receiptPath?: string; arch?: string; verifySignature?: boolean; binarySha256?: string } = {}): ManagedAppSpec {
  const version = options.version ?? OCU_VERSION;
  const arch = options.arch ?? process.arch;
  const hashMatches = (appPath: string) => options.binarySha256
    ? readFile(join(appPath, OCU_BINARY_RELATIVE)).then((bytes) => createHash("sha256").update(bytes).digest("hex") === options.binarySha256, () => false)
    : ocuBinaryHashMatches(appPath, version, arch);
  return {
    label: "Open Computer Use",
    appName: OCU_APP_NAME,
    binaryRelative: OCU_BINARY_RELATIVE,
    version,
    cacheAppPath: options.cacheAppPath ?? managedOcuAppPath(version, options.binRoot),
    receiptPath: options.receiptPath ?? ocuApplicationsReceiptPath(),
    recoveryCommand: "frely link computer on",
    adoptable: hashMatches,
    verifyInstalled: hashMatches,
    verifyStaged: async (appPath) => {
      if (!await hashMatches(appPath)) {
        throw new Error("The staged Open Computer Use bundle does not match the pinned checksum; the installed copy was left in place.");
      }
      if (options.verifySignature ?? process.platform === "darwin") {
        await execFile("/usr/bin/codesign", ["--verify", "--strict", appPath], { timeout: 30_000 })
          .catch(() => { throw new Error("The staged Open Computer Use bundle failed signature verification; the installed copy was left in place."); });
      }
    },
  };
}

/**
 * The binary Frely runs: FRELY_COMPUTER_BIN override first, then a user-installed copy the owner
 * explicitly opted into (verified at opt-in time), otherwise the pinned managed download.
 */
export function ocuBinaryPath(): string {
  if (process.env.FRELY_COMPUTER_BIN) return process.env.FRELY_COMPUTER_BIN;
  const choice = readRuntimeChoiceSync();
  if (choice.source === "external" && choice.binary) return choice.binary;
  // macOS runs the real ~/Applications bundle; other platforms run the pinned cache copy directly.
  return process.platform === "darwin" ? applicationsOcuBinaryPath() : managedOcuBinaryPath();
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

  async restart(): Promise<void> {
    await this.close();
  }
}

/** What open-computer-use prints when the OS has not yet granted it Accessibility or Screen Recording. */
export function needsPermissionText(text: string): boolean {
  return /permission is required|open-computer-use doctor/iu.test(text);
}

/**
 * Checks permissions with the upstream runtime. macOS uses a passive JSON probe; the explicit CLI owns the macOS guide.
 * On macOS the managed app lives in ~/Applications; `frely link computer on` also installs
 * `ocu`/`open-computer-use` shims in ~/.local/bin so the bare command works in a terminal.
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
