import { createHash } from "node:crypto";
import { readFile, readdir, rm, rename, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

/** `current.json` beside the installed executable: which downloaded application bundle replaces the one compiled into it. */
export interface OverlayPointer { version: string; file: string; sha256: string; minRuntimeAbi: number }
export const OVERLAY_DIRECTORY = ".frely-app";

export const overlayRoot = (executable: string): string => join(dirname(executable), OVERLAY_DIRECTORY);

/** Compares dotted release versions numerically; only stable x.y.z versions are published. */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number), right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

function parsePointer(raw: string): OverlayPointer | undefined {
  try {
    const value = JSON.parse(raw) as Partial<OverlayPointer>;
    if (typeof value.version === "string" && /^\d+\.\d+\.\d+$/u.test(value.version) && typeof value.file === "string" && /^[\w.-]+\/app\.js$/u.test(value.file)
      && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/u.test(value.sha256) && Number.isInteger(value.minRuntimeAbi)) return value as OverlayPointer;
  } catch { /* unreadable pointer: no overlay */ }
  return undefined;
}

/**
 * The overlay application to load, or undefined to use the compiled-in one. Used only when it is newer than the compiled-in version,
 * the launcher is new enough for it, and the file still matches its recorded SHA-256 (re-checked on every start).
 */
export async function selectOverlay(executable: string, embeddedVersion: string, abi: number): Promise<{ path: string; pointer: OverlayPointer } | undefined> {
  const root = overlayRoot(executable);
  const pointer = parsePointer(await readFile(join(root, "current.json"), "utf8").catch(() => ""));
  if (!pointer || pointer.minRuntimeAbi > abi || compareVersions(pointer.version, embeddedVersion) <= 0) return undefined;
  const path = join(root, pointer.file);
  const bytes = await readFile(path).catch(() => undefined);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== pointer.sha256) return undefined;
  return { path, pointer };
}

/** Writes the bundle under `<root>/<version>/app.js` and points `current.json` at it; the pointer is swapped last so a crash leaves the old one valid. */
export async function installOverlay(executable: string, bundle: Buffer, pointer: Omit<OverlayPointer, "file" | "sha256">): Promise<OverlayPointer> {
  const root = overlayRoot(executable);
  const full: OverlayPointer = { ...pointer, file: `${pointer.version}/app.js`, sha256: createHash("sha256").update(bundle).digest("hex") };
  await mkdir(join(root, pointer.version), { recursive: true, mode: 0o700 });
  await writeFile(join(root, full.file), bundle, { mode: 0o600 });
  const temporary = join(root, `current.json.${process.pid}`);
  await writeFile(temporary, JSON.stringify(full), { mode: 0o600 });
  await rename(temporary, join(root, "current.json"));
  return full;
}

/** Removes overlay versions other than the ones named (all of them, and the pointer, when none is named). */
export async function pruneOverlay(executable: string, ...keep: (string | undefined)[]): Promise<void> {
  const root = overlayRoot(executable);
  for (const name of await readdir(root).catch(() => [] as string[])) if (!keep.includes(name) && name !== "current.json") await rm(join(root, name), { recursive: true, force: true }).catch(() => {});
  if (keep.every((name) => name === undefined)) await rm(join(root, "current.json"), { force: true }).catch(() => {});
}
