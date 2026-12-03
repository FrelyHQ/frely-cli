import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, statfs, writeFile } from "node:fs/promises";
import { cpus, freemem, totalmem } from "node:os";
import { join } from "node:path";

const GB = 1024 ** 3;
const MB = 1024 ** 2;

export interface HardwareProbe {
  readonly cpuCores: number;
  readonly memoryTotalBytes: number;
  readonly memoryAvailableBytes: number;
  readonly diskFreeBytes: number;
  readonly diskTotalBytes: number;
  /** Whether a copy of a folder on this disk is a cheap clone (APFS, btrfs, XFS reflink, ReFS Dev Drive). */
  readonly cloneCopy: boolean;
  /** Measured upload speed to the file store, when measured. */
  readonly uploadBytesPerSec?: number;
}

/** What one turn used, from a trial run (`task local start --workspace session`) and refreshed by real turns. */
export interface TurnUsage {
  readonly memoryPeakBytes: number;
  readonly cpuCores: number;
  readonly seconds: number;
  readonly instanceGrowthBytes: number;
  readonly downloadBytes: number;
  readonly outputBytes: number;
}

export interface Recommendation {
  readonly slots: number;
  readonly instances: number;
  readonly diskBudgetBytes: number;
  readonly stopNewSessionsBelowFreeBytes: number;
  readonly instanceDiskLimitBytes: number;
  readonly outputLimitBytes: number;
  readonly uploadBytesPerSec?: number;
  readonly turnDownloadLimitBytes: number;
  readonly turnSeconds: number;
  readonly reservedMemoryBytes: number;
  readonly reservedCpuCores: number;
}

/** Without a trial run: assume a light turn so the first numbers are safe rather than large. */
export const DEFAULT_USAGE: TurnUsage = { memoryPeakBytes: 1 * GB, cpuCores: 1, seconds: 300, instanceGrowthBytes: 500 * MB, downloadBytes: 100 * MB, outputBytes: 50 * MB };

/** 方案 §8.4. The provider can only lower these numbers; the platform ceiling is applied by the caller. */
export function recommend(hardware: HardwareProbe, usage: TurnUsage = DEFAULT_USAGE, options: { timeoutSec?: number; platformOutputMaxBytes?: number } = {}): Recommendation {
  const reservedMemoryBytes = Math.max(4 * GB, hardware.memoryTotalBytes * 0.3);
  const reservedCpuCores = hardware.cpuCores * 0.3;
  const usableMemory = Math.max(0, hardware.memoryTotalBytes - reservedMemoryBytes);
  const usableCores = Math.max(0, hardware.cpuCores - reservedCpuCores);
  const diskBudgetBytes = Math.min(hardware.diskFreeBytes * 0.2, 50 * GB);
  const instanceDiskLimitBytes = Math.max(usage.instanceGrowthBytes * 3, 2 * GB);
  const perInstance = Math.max(usage.instanceGrowthBytes, 1);
  const byMemory = usableMemory / (Math.max(usage.memoryPeakBytes, 1) * 1.3);
  const byCpu = usableCores / Math.max(usage.cpuCores, 0.1);
  const byDisk = diskBudgetBytes / perInstance;
  const slots = Math.max(1, Math.floor(Math.min(byMemory, byCpu, byDisk, 4)));
  const instances = Math.max(1, Math.floor(Math.min(2 * slots, byDisk)));
  const outputCeiling = options.platformOutputMaxBytes ?? Number.POSITIVE_INFINITY;
  const turnSeconds = Math.max(usage.seconds * 3, 600);
  return {
    slots, instances, diskBudgetBytes,
    stopNewSessionsBelowFreeBytes: Math.max(10 * GB, hardware.diskTotalBytes * 0.1),
    instanceDiskLimitBytes,
    outputLimitBytes: Math.min(Math.max(usage.outputBytes * 3, 200 * MB), outputCeiling),
    ...(hardware.uploadBytesPerSec === undefined ? {} : { uploadBytesPerSec: Math.floor(hardware.uploadBytesPerSec * 0.5) }),
    turnDownloadLimitBytes: Math.max(usage.downloadBytes * 3, 500 * MB),
    turnSeconds: options.timeoutSec === undefined ? turnSeconds : Math.min(turnSeconds, options.timeoutSec),
    reservedMemoryBytes, reservedCpuCores,
  };
}

function run(file: string, args: string[]): Promise<boolean> {
  return new Promise((done) => execFile(file, args, { windowsHide: true, timeout: 10_000 }, (error) => done(error === null)));
}

/** Tries a one-file clone inside `dir`: macOS `cp -c`, Linux `cp --reflink=always`. Windows is reported as not cloning (Dev Drive is not detected yet). */
export async function canCloneIn(dir: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (platform !== "darwin" && platform !== "linux") return false;
  await mkdir(dir, { recursive: true });
  const probe = await mkdtemp(join(dir, "clone-probe-"));
  try {
    await writeFile(join(probe, "a"), "x");
    return await run("cp", platform === "darwin" ? ["-c", join(probe, "a"), join(probe, "b")] : ["--reflink=always", join(probe, "a"), join(probe, "b")]);
  } finally { await rm(probe, { recursive: true, force: true }).catch(() => undefined); }
}

/** Reads this computer: cores, memory, the disk under `dir`, and whether copying there is a clone. Upload speed is measured separately. */
export async function probeHardware(dir: string, options: { uploadBytesPerSec?: number } = {}): Promise<HardwareProbe> {
  await mkdir(dir, { recursive: true });
  const fs = await statfs(dir);
  return {
    cpuCores: cpus().length,
    memoryTotalBytes: totalmem(),
    memoryAvailableBytes: freemem(),
    diskFreeBytes: fs.bavail * fs.bsize,
    diskTotalBytes: fs.blocks * fs.bsize,
    cloneCopy: await canCloneIn(dir),
    ...(options.uploadBytesPerSec === undefined ? {} : { uploadBytesPerSec: options.uploadBytesPerSec }),
  };
}
