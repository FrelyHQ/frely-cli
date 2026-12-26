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

/**
 * Minimum externally installed open-computer-use release Frely will run:
 * the newest upstream release verified against the unified tool contract
 * (incl. Locked Use) on 2026-12-26. Frely no longer downloads, installs or
 * updates OCU; the owner installs it from the official channel and Frely
 * only discovers, verifies (signature + version) and routes to it.
 */
export const OCU_MIN_VERSION = "1.1.7";

/** Official install guidance, shown whenever no usable external OCU is found. */
export const OCU_INSTALL_GUIDANCE =
  "Install Open Computer Use yourself from its official channel: `npm i -g open-computer-use`, " +
  "or on macOS `brew tap ifuryst/open-computer-use && brew install open-computer-use` " +
  "(https://github.com/iFurySt/open-computer-use). Frely never downloads or installs it. " +
  "Then run `frely link computer runtime use external` to pin the verified copy, grant that exact app " +
  "Accessibility and Screen Recording, and confirm Locked Use pre-authorization before the screen locks.";

/** Identity of the genuine upstream macOS bundle; an external copy must match both to be reused. */
export const OCU_MAC_BUNDLE_ID = "com.ifuryst.opencomputeruse";
export const OCU_MAC_TEAM_ID = "J9P29FA5BX";

/**
 * sha256 of the binaries earlier Frely versions installed as the managed
 * runtime. Identification only: it tells a legacy Frely-installed
 * ~/Applications bundle (never reported as a user-installed external copy,
 * removable by `frely self uninstall`) from the owner's own copy. Nothing
 * is downloaded, installed, updated or run from these pins any more.
 */
export const LEGACY_OCU_BINARY_SHA256: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  "1.1.7": {
    "darwin-arm64": "1ec3b8e2879000f21a0082dab83ee5cb5d12ecbc638ccde8f0434cada9016d81",
    "darwin-x64": "1ec3b8e2879000f21a0082dab83ee5cb5d12ecbc638ccde8f0434cada9016d81",
  },
  "0.3.6": {
    "darwin-arm64": "abe51795827df19404de662beb69f5bc6262a1d1fdf35bab99f9978476678a58",
    "darwin-x64": "abe51795827df19404de662beb69f5bc6262a1d1fdf35bab99f9978476678a58",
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

/** Where a user-installed macOS bundle usually lives in the owner's home. */
export function applicationsOcuAppPath(home: string = homedir()): string {
  return join(applicationsDir(home), OCU_APP_NAME);
}
export function applicationsOcuBinaryPath(home: string = homedir()): string {
  return join(applicationsOcuAppPath(home), OCU_BINARY_RELATIVE);
}

/** The legacy managed cache location, only so a bundle symlinked into it is recognised as Frely's. */
function legacyCacheAppPath(binRoot = join(computerDir(), "bin")): string {
  return join(binRoot, OCU_MIN_VERSION, OCU_APP_NAME);
}

async function legacyBinaryHashMatches(appPath: string, arch: string): Promise<boolean> {
  const bytes = await readFile(join(appPath, OCU_BINARY_RELATIVE)).catch(() => null);
  if (!bytes) return false;
  const digest = createHash("sha256").update(bytes).digest("hex");
  return Object.values(LEGACY_OCU_BINARY_SHA256).some((byArch) => byArch[`darwin-${arch}`] === digest);
}

/**
 * How a legacy Frely-installed ~/Applications bundle is recognised (receipt
 * or pinned-build hash) so discovery never reports it as user-installed and
 * uninstall can remove exactly it. There is no install path behind this
 * spec any more; `recoveryCommand` names the external opt-in instead.
 */
export function legacyOcuManagedAppSpec(options: { binRoot?: string; receiptPath?: string; arch?: string } = {}): ManagedAppSpec {
  const arch = options.arch ?? process.arch;
  const hashMatches = (appPath: string) => legacyBinaryHashMatches(appPath, arch);
  return {
    label: "Open Computer Use",
    appName: OCU_APP_NAME,
    binaryRelative: OCU_BINARY_RELATIVE,
    version: OCU_MIN_VERSION,
    cacheAppPath: legacyCacheAppPath(options.binRoot),
    receiptPath: options.receiptPath ?? ocuApplicationsReceiptPath(),
    recoveryCommand: "frely link computer runtime use external",
    adoptable: hashMatches,
    verifyInstalled: hashMatches,
  };
}

/**
 * The pinned external binary, when one is configured without discovery:
 * FRELY_COMPUTER_BIN override first, then the copy the owner explicitly
 * opted into. Undefined means "discover" (see external.ts); there is no
 * managed fallback path.
 */
export function pinnedOcuBinaryPath(): string | undefined {
  if (process.env.FRELY_COMPUTER_BIN) return process.env.FRELY_COMPUTER_BIN;
  return readRuntimeChoiceSync()?.binary;
}

export class OcuNotInstalledError extends Error {
  constructor(detail?: string) {
    super(`Open Computer Use is not installed${detail ? ` (${detail})` : ""}. ${OCU_INSTALL_GUIDANCE}`);
    this.name = "OcuNotInstalledError";
  }
}

/**
 * Lazily started stdio client for an externally installed open-computer-use
 * binary; restarts on the next call after it dies. `resolveBinary` discovers
 * and verifies the external copy on each (re)connect, so installing OCU
 * after Frely started is picked up without a restart; a missing copy is an
 * install-guidance error, never a silent download.
 */
export class StdioOcuBackend implements OcuBackend {
  private client: Client | undefined;
  private starting: Promise<Client> | undefined;

  constructor(private readonly resolveBinary: () => Promise<string>) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    this.starting ??= (async () => {
      const binary = await this.resolveBinary();
      await access(binary).catch(() => { throw new OcuNotInstalledError(`expected ${binary}`); });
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
 * Permissions belong to the exact externally installed app, so the binary
 * must be the discovered/verified copy, never a Frely-managed one.
 */
/** Parses the passive macOS `doctor --json` probe into routing permissions.
 * Unknown fields stay undefined (unknown is not a blocker). */
export function parseOcuDoctorPermissions(raw: string): { accessibility?: boolean; screenRecording?: boolean } {
  try {
    const start = raw.indexOf("{");
    if (start < 0) return {};
    const row = JSON.parse(raw.slice(start)) as Record<string, unknown>;
    return {
      ...(typeof row.accessibilityTrusted === "boolean" ? { accessibility: row.accessibilityTrusted } : {}),
      ...(typeof row.screenCaptureGranted === "boolean" ? { screenRecording: row.screenCaptureGranted } : {}),
    };
  } catch { return {}; }
}

export async function runOcuDoctor(binary: string): Promise<string> {
  await access(binary).catch(() => { throw new OcuNotInstalledError(`expected ${binary}`); });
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
