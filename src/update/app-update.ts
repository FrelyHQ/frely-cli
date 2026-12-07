import { execFile as execFileCallback } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { installOverlay, overlayRoot, pruneOverlay } from "../app-overlay.js";
import { runtimeInfo } from "../runtime-info.js";
import type { Installation } from "./installation.js";
import { appSources, type Release, type ReleaseSource } from "./release.js";
import type { rankSources } from "./source-probe.js";
import { checkReleaseSignature } from "./release-signature.js";
import type { PreparedUpdate } from "./update.js";

const execFile = promisify(execFileCallback);
const APP_ASSET = "frely-app.js";
const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;

export interface AppUpdateDependencies {
  fetchFile(url: string, destination: string, maxBytes: number): Promise<void>;
  gunzip(archive: string, destination: string, maxBytes: number): Promise<void>;
  /** Unpacks an npm tarball into a directory (it holds `package/...`). */
  unpack(tarball: string, directory: string): Promise<void>;
  /** Runs the executable with the given bundle in place of the installed application and returns what `--version` prints. */
  probe(executable: string, bundle: string): Promise<string>;
  /** Orders GitHub and npmmirror by measured speed; absent keeps the given order. */
  rank?: typeof rankSources | null;
  signing?: { keys?: readonly string[]; required?: boolean };
  /** The launcher this process runs under; undefined outside a compiled executable (source and npm installs have no overlay). */
  abi?: number | undefined;
}

export async function probeBundle(executable: string, bundle: string): Promise<string> {
  return (await execFile(executable, ["--version"], { env: { ...process.env, FRELY_APP_PATH: bundle }, timeout: 15000, maxBuffer: 65536 })).stdout.trim();
}

/** What one source supplies: the plain bundle, its checksum line and optional signature, and the manifest. */
interface Fetched { manifestPath: string; bundle: string; checksumText: string; signature: string | undefined }

/**
 * An update that replaces only the application bundle (about 2 MB) and keeps the installed runtime. The bundle comes from the GitHub release or
 * from the @frelyhq/cli-app npm package (npmmirror, npmjs), whichever answers first. Returns undefined whenever that is not possible (not a
 * compiled installation, the release has no bundle, the bundle needs a newer runtime, a download or check failed): the caller then downloads the
 * whole executable as before. Nothing is changed until `apply`.
 */
export async function prepareAppUpdate(installation: Installation, release: Release, deps: AppUpdateDependencies): Promise<PreparedUpdate | undefined> {
  const abi = "abi" in deps ? deps.abi : runtimeInfo()?.abi;
  if (installation.method !== "standalone" || abi === undefined || process.env.FRELY_UPDATE_FULL) return undefined;
  const github = release.sources?.find((candidate) => candidate.kind === "github");
  const sources: ReleaseSource[] = [...(github ? [github] : []), ...appSources(release.version)];
  const stage = await mkdtemp(join(dirname(installation.entry), ".frely-update-"));
  try {
    const fetchFrom = async (source: ReleaseSource): Promise<Fetched> => {
      const where = join(stage, "source");
      await rm(where, { recursive: true, force: true }); await mkdir(where);
      const manifestPath = join(where, "manifest.json"), bundle = join(where, "app.js");
      if (source.kind === "github") {
        await deps.fetchFile(`${source.baseUrl}/app-manifest.json`, manifestPath, 4096);
        await deps.fetchFile(`${source.baseUrl}/${APP_ASSET}.sha256`, join(where, "checksum"), 1024);
        await deps.fetchFile(`${source.baseUrl}/${APP_ASSET}.sha256.sig`, join(where, "checksum.sig"), 1024).catch(() => {});
        await deps.fetchFile(`${source.baseUrl}/${APP_ASSET}.gz`, join(where, "app.gz"), MAX_BUNDLE_BYTES);
        await deps.gunzip(join(where, "app.gz"), bundle, MAX_BUNDLE_BYTES);
        return { manifestPath, bundle, checksumText: await readFile(join(where, "checksum"), "utf8"), signature: await readFile(join(where, "checksum.sig"), "utf8").catch(() => undefined) };
      }
      await deps.fetchFile(source.tarballUrl, join(where, "package.tgz"), MAX_BUNDLE_BYTES);
      await mkdir(join(where, "npm"));
      await deps.unpack(join(where, "package.tgz"), join(where, "npm"));
      const packed = join(where, "npm", "package");
      await copyFile(join(packed, "app-manifest.json"), manifestPath);
      await copyFile(join(packed, APP_ASSET), bundle);
      return { manifestPath, bundle, checksumText: await readFile(join(packed, `${APP_ASSET}.sha256`), "utf8"), signature: await readFile(join(packed, `${APP_ASSET}.sha256.sig`), "utf8").catch(() => undefined) };
    };
    let chosen: { fetched: Fetched; manifest: { minRuntimeAbi: number; sha256: string } } | undefined;
    const rank = "rank" in deps ? deps.rank : null;
    for (const source of rank ? await rank(sources, `${APP_ASSET}.gz`) : sources) {
      try {
        const fetched = await fetchFrom(source);
        const manifest = JSON.parse(await readFile(fetched.manifestPath, "utf8")) as { version?: unknown; minRuntimeAbi?: unknown; sha256?: unknown };
        // A release that needs a newer runtime is the same on every source: stop here and take the full download.
        if (manifest.version !== release.version || !Number.isInteger(manifest.minRuntimeAbi) || (manifest.minRuntimeAbi as number) > abi
          || typeof manifest.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(manifest.sha256)) { if (source.kind === "github") break; continue; }
        checkReleaseSignature({ version: release.version, asset: APP_ASSET, checksumText: fetched.checksumText, signature: fetched.signature, ...(deps.signing ?? {}) });
        const hash = createHash("sha256").update(await readFile(fetched.bundle)).digest("hex");
        if (hash !== /^([a-fA-F0-9]{64})/u.exec(fetched.checksumText)?.[1]?.toLowerCase() || hash !== manifest.sha256) throw new Error("Application bundle checksum mismatch.");
        if (await deps.probe(installation.entry, fetched.bundle) !== release.version) throw new Error("The downloaded application did not report the target version.");
        chosen = { fetched, manifest: { minRuntimeAbi: manifest.minRuntimeAbi as number, sha256: hash } };
        break;
      } catch { /* next source */ }
    }
    if (!chosen) throw new Error("No source supplied a usable application bundle.");
    const bytes = await readFile(chosen.fetched.bundle), minRuntimeAbi = chosen.manifest.minRuntimeAbi;
    const root = overlayRoot(installation.entry), pointerPath = join(root, "current.json");
    const previous = await readFile(pointerPath).catch(() => undefined);
    const previousVersion = previous ? (JSON.parse(previous.toString("utf8")) as { version?: unknown }).version : undefined;
    return {
      apply: async () => {
        await installOverlay(installation.entry, bytes, { version: release.version, minRuntimeAbi });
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
