import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { OCU_BINARY_SHA256, OCU_VERSION, ocuBinaryPath, pinnedOcuVersion } from "./ocu.js";
import { readRuntimeChoiceSync } from "./state.js";

const execFile = promisify(execFileCallback);

/**
 * The pinned open-computer-use release (plan computer-use D7): the npm tarball bundles every platform's
 * binary, and its sha512 integrity is fixed here, so a changed or tampered download is refused.
 * Bumping OCU_VERSION means updating both constants from `npm view open-computer-use@<version> dist`.
 */
export const OCU_TARBALL_URL = `https://registry.npmjs.org/open-computer-use/-/open-computer-use-${OCU_VERSION}.tgz`;
const OCU_INTEGRITY_BY_VERSION: Record<string, string> = {
  "0.3.6": "sha512-pGNfWBBefl5qzQMo6rkC/e28sOfeczTQ0hEKkYn2sXwti38uz+fC4Y0oBdtnNACemsNVR06Dzp6SozJjkpkbSg==",
  "1.1.7": "sha512-xDCqvaDGL1xuQDf1AbkHmmd6lqo91eNs1XUe30CuXNMm5t4jb2Ety8AQRsy4VH8PoMo3iisEofVJKH+xF4BZ9Q==",
};
export const OCU_TARBALL_INTEGRITY = OCU_INTEGRITY_BY_VERSION[OCU_VERSION]!;
const MAX_TARBALL_BYTES = 64 * 1024 * 1024;

export class OcuRuntimeError extends Error {
  constructor(readonly code: "unsupported_platform" | "download_failed" | "integrity_mismatch" | "extract_failed", message: string) {
    super(message);
    this.name = "OcuRuntimeError";
  }
}

export interface OcuRuntimeOptions {
  fetchImpl?: typeof fetch;
  url?: string;
  integrity?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  /** Install target; defaults to the directory the toolset launches the binary from. */
  binaryPath?: string;
  signal?: AbortSignal;
}

/** Path of the part of the tarball to extract for this platform, and what it becomes in the install directory. */
function layout(platform: NodeJS.Platform, arch: string): { member: string; kind: "app" | "binary"; source: string } {
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : undefined;
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) return { member: "package/dist/Open Computer Use.app", kind: "app", source: "Open Computer Use.app" };
  if (platform === "linux" && cpu) return { member: `package/dist/linux/${cpu}/open-computer-use`, kind: "binary", source: `dist/linux/${cpu}/open-computer-use` };
  if (platform === "win32" && cpu) return { member: `package/dist/windows/${cpu}/open-computer-use.exe`, kind: "binary", source: `dist/windows/${cpu}/open-computer-use.exe` };
  throw new OcuRuntimeError("unsupported_platform", `Computer use is not available for ${platform}-${arch}.`);
}

/** Download the pinned tarball, verify its integrity, and install this platform's runtime. Idempotent. */
export async function installOcuRuntime(options: OcuRuntimeOptions = {}): Promise<string> {
  if (!options.binaryPath && process.env.FRELY_COMPUTER_BIN) throw new OcuRuntimeError("extract_failed", "The computer-use override is not managed by Frely.");
  if (!options.binaryPath && readRuntimeChoiceSync().source === "external") throw new OcuRuntimeError("extract_failed", "A user-installed open-computer-use is selected; switch back with `frely link computer runtime use managed` to use the managed runtime.");
  const target = options.binaryPath ?? ocuBinaryPath();
  const platform = options.platform ?? process.platform;
  const plan = layout(platform, options.arch ?? process.arch);
  const release = pinnedOcuVersion(platform);
  if (await lstat(target).then((entry) => entry.isFile(), () => false)) {
    // Re-verify the installed binary against the pinned hash before trusting it. A mismatch is
    // moved aside (never run, never silently deleted) and the pinned release is installed fresh.
    const expected = OCU_BINARY_SHA256[release]?.[`${platform}-${options.arch ?? process.arch}`];
    if (!expected || options.integrity) return target;
    const bytes = await readFile(target).catch(() => null);
    if (bytes && createHash("sha256").update(bytes).digest("hex") === expected) return target;
    const installDir = plan.kind === "app" ? dirname(dirname(dirname(dirname(target)))) : dirname(target);
    await rename(installDir, `${installDir}.mismatch-${Date.now()}`).catch(() => undefined);
    if (await lstat(target).then((entry) => entry.isFile(), () => false)) {
      throw new OcuRuntimeError("integrity_mismatch", "The installed computer-use runtime does not match the pinned checksum and could not be replaced; remove it and run `frely link computer on` again.");
    }
  }
  const url = options.url ?? `https://registry.npmjs.org/open-computer-use/-/open-computer-use-${release}.tgz`;
  if (!url.startsWith("https://") && !(options.url && options.fetchImpl)) throw new OcuRuntimeError("download_failed", "The runtime must be downloaded over HTTPS.");
  const timeout = AbortSignal.timeout(45_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await (options.fetchImpl ?? fetch)(url, { redirect: "error", signal }).catch((error: unknown) => {
    throw new OcuRuntimeError("download_failed", `Could not download the computer-use runtime: ${error instanceof Error ? error.message : "network error"}`);
  });
  if (!response.ok) throw new OcuRuntimeError("download_failed", `Could not download the computer-use runtime (HTTP ${response.status}).`);
  const reader = response.body?.getReader();
  if (!reader) throw new OcuRuntimeError("download_failed", "The runtime download is empty.");
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_TARBALL_BYTES) throw new OcuRuntimeError("download_failed", "The runtime download is larger than expected.");
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error instanceof OcuRuntimeError ? error : new OcuRuntimeError("download_failed", "The runtime download did not complete.");
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  const expected = options.integrity ?? OCU_INTEGRITY_BY_VERSION[release]!;
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== expected) {
    throw new OcuRuntimeError("integrity_mismatch", "The downloaded runtime does not match the pinned checksum and was discarded.");
  }
  const installDir = plan.kind === "app" ? dirname(dirname(dirname(dirname(target)))) : dirname(target);
  await mkdir(dirname(installDir), { recursive: true });
  const stage = await mkdtemp(join(dirname(installDir), ".computer-install-"));
  try {
    const archive = join(stage, "runtime.tgz");
    await writeFile(archive, bytes);
    try {
      await execFile("tar", ["-xzf", archive, "-C", stage, plan.member], { timeout: 30_000, signal });
    } catch (error) {
      throw new OcuRuntimeError("extract_failed", `Could not unpack the computer-use runtime: ${error instanceof Error ? error.message : "tar failed"}`);
    }
    const extracted = join(stage, "package", "dist", ...(plan.kind === "app" ? [plan.source] : plan.source.split("/").slice(1)));
    const staged = join(stage, "ready");
    await mkdir(staged, { recursive: true });
    if (plan.kind === "app") await cp(extracted, join(staged, plan.source), { recursive: true, verbatimSymlinks: true });
    else {
      await cp(extracted, join(staged, plan.source.split("/").pop()!));
      if (process.platform !== "win32") await chmod(join(staged, plan.source.split("/").pop()!), 0o755);
    }
    const binary = plan.kind === "app" ? join(staged, plan.source, "Contents", "MacOS", "OpenComputerUse") : join(staged, plan.source.split("/").pop()!);
    const executable = await lstat(binary).catch(() => null);
    // Windows does not report POSIX execute bits, even when a test extracts a macOS bundle.
    // A bundle staged on macOS must still have its original executable mode.
    const missingExecuteBit = plan.kind === "app" && process.platform !== "win32" && executable !== null && !(executable.mode & 0o111);
    if (!executable?.isFile() || executable.size === 0 || missingExecuteBit) {
      throw new OcuRuntimeError("extract_failed", "The runtime archive does not contain the expected executable.");
    }
    // Version directories are immutable. Another process may have won; never remove an installed runtime.
    try { await rename(staged, installDir); }
    catch {
      if (!await lstat(target).then((entry) => entry.isFile(), () => false)) {
        throw new OcuRuntimeError("extract_failed", "The runtime could not be installed; previous versions were left in place.");
      }
    }
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return target;
}
