import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { installOverlay, overlayRoot, pruneOverlay } from "../app-overlay.js";
import { runtimeInfo } from "../runtime-info.js";
import type { Installation } from "./installation.js";
import type { Release } from "./release.js";
import { checkReleaseSignature } from "./release-signature.js";
import type { PreparedUpdate } from "./update.js";

const execFile = promisify(execFileCallback);
const APP_ASSET = "frely-app.js";
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;

export interface AppUpdateDependencies {
  fetchFile(url: string, destination: string, maxBytes: number): Promise<void>;
  gunzip(archive: string, destination: string, maxBytes: number): Promise<void>;
  /** Runs the executable with the given bundle in place of the installed application and returns what `--version` prints. */
  probe(executable: string, bundle: string): Promise<string>;
  signing?: { keys?: readonly string[]; required?: boolean };
  /** The launcher this process runs under; undefined outside a compiled executable (source and npm installs have no overlay). */
  abi?: number | undefined;
}

export async function probeBundle(executable: string, bundle: string): Promise<string> {
  return (await execFile(executable, ["--version"], { env: { ...process.env, FRELY_APP_PATH: bundle }, timeout: 15000, maxBuffer: 65536 })).stdout.trim();
}

/**
 * An update that replaces only the application bundle (about 2 MB) and keeps the installed runtime. Returns undefined whenever that is not
 * possible (not a compiled installation, the release has no bundle, the bundle needs a newer runtime, a download or check failed): the caller
 * then downloads the whole executable as before. Nothing is changed until `apply`.
 */
export async function prepareAppUpdate(installation: Installation, release: Release, deps: AppUpdateDependencies): Promise<PreparedUpdate | undefined> {
  const abi = "abi" in deps ? deps.abi : runtimeInfo()?.abi;
  if (installation.method !== "standalone" || abi === undefined || process.env.FRELY_UPDATE_FULL) return undefined;
  const source = release.sources?.find((candidate) => candidate.kind === "github");
  if (!source || source.kind !== "github") return undefined;
  const stage = await mkdtemp(join(dirname(installation.entry), ".frely-update-"));
  try {
    const manifestPath = join(stage, "manifest.json");
    await deps.fetchFile(`${source.baseUrl}/app-manifest.json`, manifestPath, 4096);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version?: unknown; minRuntimeAbi?: unknown; sha256?: unknown };
    if (manifest.version !== release.version || !Number.isInteger(manifest.minRuntimeAbi) || (manifest.minRuntimeAbi as number) > abi
      || typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(manifest.sha256)) throw new Error("This release needs a newer runtime.");
    const checksumPath = join(stage, "checksum"), signaturePath = join(stage, "checksum.sig"), archive = join(stage, "app.gz"), bundle = join(stage, "app.js");
    await deps.fetchFile(`${source.baseUrl}/${APP_ASSET}.sha256`, checksumPath, 1024);
    await deps.fetchFile(`${source.baseUrl}/${APP_ASSET}.sha256.sig`, signaturePath, 1024).catch(() => rm(signaturePath, { force: true }));
    await deps.fetchFile(`${source.baseUrl}/${APP_ASSET}.gz`, archive, MAX_BUNDLE_BYTES);
    await deps.gunzip(archive, bundle, MAX_BUNDLE_BYTES);
    const checksumText = await readFile(checksumPath, "utf8");
    checkReleaseSignature({ version: release.version, asset: APP_ASSET, checksumText, signature: await readFile(signaturePath, "utf8").catch(() => undefined), ...(deps.signing ?? {}) });
    const bytes = await readFile(bundle), hash = createHash("sha256").update(bytes).digest("hex");
    if (hash !== /^([a-fA-F0-9]{64})/u.exec(checksumText)?.[1]?.toLowerCase() || hash !== manifest.sha256) throw new Error("Application bundle checksum mismatch.");
    if (await deps.probe(installation.entry, bundle) !== release.version) throw new Error("The downloaded application did not report the target version.");
    const root = overlayRoot(installation.entry), pointerPath = join(root, "current.json");
    const previous = await readFile(pointerPath).catch(() => undefined);
    const previousVersion = previous ? (JSON.parse(previous.toString("utf8")) as { version?: unknown }).version : undefined;
    return {
      apply: async () => {
        await installOverlay(installation.entry, bytes, { version: release.version, minRuntimeAbi: manifest.minRuntimeAbi as number });
        await pruneOverlay(installation.entry, release.version, typeof previousVersion === "string" ? previousVersion : undefined);
      },
      restore: async () => {
        if (previous) await writeFile(pointerPath, previous, { mode: 0o600 });
        else await rm(pointerPath, { force: true });
        await stat(root).then(() => rm(join(root, release.version), { recursive: true, force: true }), () => {});
      },
      cleanup: () => rm(stage, { recursive: true, force: true }),
    };
  } catch { await rm(stage, { recursive: true, force: true }); return undefined; }
}

