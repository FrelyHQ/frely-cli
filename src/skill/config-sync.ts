import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { CloudToolCaller } from "./cloud-item.js";
import { loadOrCreateDeviceSealKey, type DeviceSealKey } from "./sealed.js";

/**
 * Skill config sync (`skill_configs.*`): a Skill's local config files (`~/.agents/skills-config/<skill>/` globally,
 * `<project>/.agents/skills-config/<skill>/` per project) are the original; Frely holds an optional encrypted copy
 * so another device can restore them. Rules:
 *  - only `data.local.yaml` (kind private) and `secrets.local.yaml` (kind secret, can be switched off) sync;
 *    binary attachments never sync unless that Skill is explicitly opted in, and then only inside the cap;
 *  - blobs are AES-256-GCM under a per-user config key. The key itself is stored on the server only wrapped to a
 *    device's X25519 seal key (the sealed-item key); a new device posts a key-request and an existing device wraps
 *    the key to it on its next pass. There is no passkey-PRF wrapping yet (the relay has no PRF support), so
 *    enrollment needs one existing device to run a pass once; losing every device key is recovered from any
 *    device's local files with `frely item config-sync recover`, which rotates the key and re-uploads;
 *  - no per-blob cap: blobs count into the account storage pool at stored ciphertext size; an engineering bound is checked here before any
 *    upload (an over-cap config is refused locally, files untouched) and again on the server;
 *  - a write carries the version it was based on; a conflict keeps both copies on the server and the local file
 *    is never overwritten by a pull that would lose a local change — the user resolves it by editing and syncing.
 */
/** Engineering bound for one config blob upload; the account storage pool governs on the server. */
export const SKILL_CONFIG_LIMIT_BYTES = 64 * 1024 * 1024;
export const CONFIG_KEY_SKILL = "__config_key__";
const FILES = { private: "data.local.yaml", secret: "secrets.local.yaml" } as const;
export type ConfigKind = keyof typeof FILES;
export type ConfigScope = "global" | "project";

export interface ConfigSyncSettings {
  /** Sync the secret blob too (default on; off leaves secrets on this device only). */
  readonly secretSync: boolean;
  /** Skills whose binary attachments sync as well (default none). */
  readonly attachmentSkills: readonly string[];
}

export interface ConfigSyncResult {
  readonly synced: boolean;
  readonly uploaded: readonly string[];
  readonly downloaded: readonly string[];
  readonly conflicts: readonly string[];
  readonly refused: readonly string[];
  readonly enrolled: readonly string[];
  readonly waitingForKey: boolean;
  readonly totalBytes: number;
  readonly limitBytes: number;
}

const EMPTY: ConfigSyncResult = Object.freeze({
  synced: false, uploaded: [], downloaded: [], conflicts: [], refused: [], enrolled: [],
  waitingForKey: false, totalBytes: 0, limitBytes: SKILL_CONFIG_LIMIT_BYTES,
});

interface EntryMeta {
  skill: string; scope: ConfigScope; project: string; kind: string;
  version: number; schemaVersion: number; sizeBytes: number; updatedAt: string;
  conflict: { sizeBytes: number; updatedAt: string } | null;
}

interface LocalState {
  version: 1;
  settings: ConfigSyncSettings;
  /** Last synced server version + local content hash per entry key, so a pass can tell who changed. */
  entries: Record<string, { version: number; hash: string }>;
  /** Project identifier -> local project directory, remembered when a project syncs from here. */
  projects: Record<string, string>;
}

const entryKey = (skill: string, scope: string, project: string, kind: string) => `${skill}|${scope}|${project}|${kind}`;
const hashOf = (content: Buffer) => createHash("sha256").update(content).digest("hex");

export function configSyncStatePath(home: string): string {
  return join(home, ".config", "frely", "skill-config-sync.json");
}

export async function readConfigSyncState(home = homedir()): Promise<LocalState> {
  try {
    const parsed = JSON.parse(await readFile(configSyncStatePath(home), "utf8")) as Partial<LocalState>;
    return {
      version: 1,
      settings: {
        secretSync: parsed.settings?.secretSync !== false,
        attachmentSkills: Array.isArray(parsed.settings?.attachmentSkills) ? parsed.settings.attachmentSkills.filter((s): s is string => typeof s === "string") : [],
      },
      entries: parsed.entries && typeof parsed.entries === "object" ? parsed.entries : {},
      projects: parsed.projects && typeof parsed.projects === "object" ? parsed.projects : {},
    };
  } catch {
    return { version: 1, settings: { secretSync: true, attachmentSkills: [] }, entries: {}, projects: {} };
  }
}

async function writeConfigSyncState(home: string, state: LocalState): Promise<void> {
  const path = configSyncStatePath(home);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, path);
}

export async function setConfigSyncSettings(home: string, patch: Partial<ConfigSyncSettings>): Promise<ConfigSyncSettings> {
  const state = await readConfigSyncState(home);
  state.settings = { ...state.settings, ...patch };
  await writeConfigSyncState(home, state);
  return state.settings;
}

/** A stable project identifier from the project directory name; the path itself never leaves the device. */
export function projectIdOf(projectDir: string): string {
  const name = basename(resolve(projectDir)).replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[^A-Za-z0-9]+/u, "") || "project";
  const digest = createHash("sha256").update(resolve(projectDir)).digest("hex").slice(0, 8);
  return `${name.slice(0, 64)}-${digest}`;
}

// --- encryption ---------------------------------------------------------------

const WRAP_INFO = Buffer.from("frely.skill-config.key.wrap.v1");

/** This device's fingerprint in key-copy entries: derived from its seal public key, stable across logins. */
export function deviceFingerprint(device: DeviceSealKey): string {
  return createHash("sha256").update(Buffer.from(device.publicKey, "base64url")).digest("base64url").slice(0, 22);
}

/** Wraps the config key to a device's X25519 public key (ECIES, same construction as sealed-item leases). */
export function wrapConfigKey(configKey: Buffer, publicKeyBase64url: string): string {
  const ephemeral = generateKeyPairSync("x25519");
  const ephemeralRaw = Buffer.from(String(ephemeral.publicKey.export({ format: "jwk" }).x), "base64url");
  const shared = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: publicKeyBase64url }, format: "jwk" }),
  });
  const salt = Buffer.concat([ephemeralRaw, Buffer.from(publicKeyBase64url, "base64url")]);
  const wrapKey = Buffer.from(hkdfSync("sha256", shared, salt, WRAP_INFO, 32));
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrapKey, nonce);
  cipher.setAAD(Buffer.from(CONFIG_KEY_SKILL));
  const body = Buffer.concat([cipher.update(configKey), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ v: 1, epk: ephemeralRaw.toString("base64url"), nonce: nonce.toString("base64url"), wrapped: body.toString("base64url") });
}

export function unwrapConfigKey(device: DeviceSealKey, blob: string): Buffer {
  const parsed = JSON.parse(blob) as { epk: string; nonce: string; wrapped: string };
  const shared = diffieHellman({
    privateKey: device.privateKey,
    publicKey: createPublicKey({ key: { kty: "OKP", crv: "X25519", x: parsed.epk }, format: "jwk" }),
  });
  const salt = Buffer.concat([Buffer.from(parsed.epk, "base64url"), Buffer.from(device.publicKey, "base64url")]);
  const wrapKey = Buffer.from(hkdfSync("sha256", shared, salt, WRAP_INFO, 32));
  const body = Buffer.from(parsed.wrapped, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", wrapKey, Buffer.from(parsed.nonce, "base64url"));
  decipher.setAAD(Buffer.from(CONFIG_KEY_SKILL));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
}

/** One config file as the stored blob: AES-256-GCM ciphertext with the entry identity as associated data. */
export function encryptConfigBlob(configKey: Buffer, aad: string, plaintext: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", configKey, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ v: 1, alg: "A256GCM", nonce: nonce.toString("base64url"), ct: body.toString("base64url") });
}

export function decryptConfigBlob(configKey: Buffer, aad: string, blob: string): Buffer {
  const parsed = JSON.parse(blob) as { nonce: string; ct: string };
  const body = Buffer.from(parsed.ct, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", configKey, Buffer.from(parsed.nonce, "base64url"));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(body.subarray(body.length - 16));
  return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
}

/** Client-side engineering-bound precheck on the exact stored blob, before anything is sent. */
export function assertBlobWithinCap(blob: string, label: string): void {
  const size = Buffer.byteLength(blob, "utf8");
  if (size > SKILL_CONFIG_LIMIT_BYTES) {
    throw new Error(`${label} would sync as ${size} bytes, over the ${SKILL_CONFIG_LIMIT_BYTES}-byte engineering bound for one config blob by ${size - SKILL_CONFIG_LIMIT_BYTES}. Nothing was uploaded and the local file is untouched; shrink it or turn its sync off.`);
  }
}

// --- sync pass ----------------------------------------------------------------

interface LocalEntry {
  skill: string; scope: ConfigScope; project: string; kind: ConfigKind;
  dir: string; content: Buffer;
}

async function readLocalEntries(home: string, projectDir: string | undefined, settings: ConfigSyncSettings): Promise<LocalEntry[]> {
  const roots: Array<{ scope: ConfigScope; project: string; root: string }> = [
    { scope: "global", project: "", root: join(home, ".agents", "skills-config") },
  ];
  if (projectDir) roots.push({ scope: "project", project: projectIdOf(projectDir), root: join(resolve(projectDir), ".agents", "skills-config") });
  const entries: LocalEntry[] = [];
  for (const { scope, project, root } of roots) {
    let skills: string[] = [];
    try { skills = (await readdir(root, { withFileTypes: true })).filter(d => d.isDirectory()).map(d => d.name); } catch { continue; }
    for (const skill of skills.sort()) {
      if (!/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(skill)) continue;
      const dir = join(root, skill);
      for (const kind of ["private", "secret"] as const) {
        if (kind === "secret" && !settings.secretSync) continue;
        const parts: Array<{ name: string; content: Buffer }> = [];
        try { parts.push({ name: FILES[kind], content: await readFile(join(dir, FILES[kind])) }); } catch { /* absent */ }
        if (kind === "private" && settings.attachmentSkills.includes(skill)) {
          for (const file of (await readdir(dir).catch(() => [])).sort()) {
            if (file === FILES.private || file === FILES.secret || file === "config.yaml") continue;
            const info = await stat(join(dir, file)).catch(() => null);
            if (info?.isFile()) parts.push({ name: file, content: await readFile(join(dir, file)) });
          }
        }
        if (parts.length === 0) continue;
        const bundle = Buffer.from(JSON.stringify({
          v: 1, files: parts.map(p => ({ name: p.name, data: p.content.toString("base64") })),
        }));
        entries.push({ skill, scope, project, kind, dir, content: bundle });
      }
    }
  }
  return entries;
}

async function writeLocalEntry(dir: string, bundle: Buffer): Promise<void> {
  const parsed = JSON.parse(bundle.toString("utf8")) as { files: Array<{ name: string; data: string }> };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const file of parsed.files) {
    if (basename(file.name) !== file.name) continue;
    const path = join(dir, file.name);
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, Buffer.from(file.data, "base64"), { mode: 0o600 });
    await rename(tmp, path);
  }
}

function parseList(value: unknown): { items: EntryMeta[]; totalBytes: number } | null {
  if (value === null || typeof value !== "object" || !Array.isArray((value as { items?: unknown }).items)) return null;
  const items: EntryMeta[] = [];
  for (const raw of (value as { items: unknown[] }).items) {
    if (raw === null || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (typeof item.skill !== "string" || typeof item.version !== "number") continue;
    items.push({
      skill: item.skill, scope: item.scope === "project" ? "project" : "global",
      project: typeof item.project === "string" ? item.project : "",
      kind: typeof item.kind === "string" ? item.kind : "private",
      version: item.version, schemaVersion: typeof item.schemaVersion === "number" ? item.schemaVersion : 1,
      sizeBytes: typeof item.sizeBytes === "number" ? item.sizeBytes : 0,
      updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : "",
      conflict: item.conflict && typeof item.conflict === "object"
        ? { sizeBytes: Number((item.conflict as Record<string, unknown>).sizeBytes ?? 0), updatedAt: String((item.conflict as Record<string, unknown>).updatedAt ?? "") }
        : null,
    });
  }
  return { items, totalBytes: Number((value as { totalBytes?: unknown }).totalBytes ?? 0) };
}

let running = false;

/**
 * One sync pass. Global entries always; project entries when `projectDir` names a project (its first sync pulls,
 * later passes push local changes). `direction` limits the pass for pull/push commands. Failures of the list call
 * (offline, signed out, group not granted yet) are silent in the background service.
 */
export async function syncSkillConfigs(input: {
  readonly call: CloudToolCaller;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly projectDir?: string;
  readonly direction?: "both" | "pull" | "push";
  /** Rotate the config key and re-upload everything from the local files (lost-key recovery). */
  readonly recover?: boolean;
}): Promise<ConfigSyncResult> {
  if (running) return EMPTY;
  running = true;
  try {
    const home = input.home ?? homedir();
    const state = await readConfigSyncState(home);
    if (input.projectDir) state.projects[projectIdOf(input.projectDir)] = resolve(input.projectDir);
    const listed = parseList(await input.call("skill_configs.list", {}).catch(() => null));
    if (listed === null) return EMPTY;
    const remote = new Map(listed.items.map(item => [entryKey(item.skill, item.scope, item.project, item.kind), item]));
    const device = await loadOrCreateDeviceSealKey(input.env ?? process.env, home);
    const fingerprint = deviceFingerprint(device);
    const uploaded: string[] = [], downloaded: string[] = [], conflicts: string[] = [], refused: string[] = [], enrolled: string[] = [];

    // Config key: unwrap this device's copy, create the first one, or ask an existing device to enroll this one.
    let configKey: Buffer | null = null;
    const ownCopy = remote.get(entryKey(CONFIG_KEY_SKILL, "global", fingerprint, "key"));
    if (ownCopy && !input.recover) {
      const got = await input.call("skill_configs.get", { skill: CONFIG_KEY_SKILL, scope: "global", project: fingerprint, kind: "key" }).catch(() => null);
      if (got && typeof got.blob === "string") {
        try { configKey = unwrapConfigKey(device, got.blob); } catch { configKey = null; }
      }
    }
    const anyKey = listed.items.some(item => item.skill === CONFIG_KEY_SKILL && item.kind === "key");
    if (configKey === null && (!anyKey || input.recover)) {
      configKey = randomBytes(32);
      const blob = wrapConfigKey(configKey, device.publicKey);
      await input.call("skill_configs.put", {
        skill: CONFIG_KEY_SKILL, scope: "global", project: fingerprint, kind: "key",
        blob, schemaVersion: 1, baseVersion: ownCopy?.version ?? 0,
      });
      if (input.recover) state.entries = {};
    }
    if (configKey === null) {
      // No copy for this device yet: leave a request an existing device fulfills on its next pass.
      const request = remote.get(entryKey(CONFIG_KEY_SKILL, "global", fingerprint, "key-request"));
      if (!request) {
        await input.call("skill_configs.put", {
          skill: CONFIG_KEY_SKILL, scope: "global", project: fingerprint, kind: "key-request",
          blob: JSON.stringify({ v: 1, publicKey: device.publicKey }), schemaVersion: 1, baseVersion: 0,
        }).catch(() => null);
      }
      await writeConfigSyncState(home, state);
      return { ...EMPTY, synced: true, waitingForKey: true, totalBytes: listed.totalBytes };
    }
    // Enroll devices that asked: wrap the key to each requesting public key, then drop the request.
    for (const item of listed.items) {
      if (item.skill !== CONFIG_KEY_SKILL || item.kind !== "key-request" || item.project === fingerprint) continue;
      const got = await input.call("skill_configs.get", { skill: CONFIG_KEY_SKILL, scope: "global", project: item.project, kind: "key-request" }).catch(() => null);
      const publicKey = got && typeof got.blob === "string" ? (JSON.parse(got.blob) as { publicKey?: unknown }).publicKey : null;
      if (typeof publicKey !== "string") continue;
      const existing = remote.get(entryKey(CONFIG_KEY_SKILL, "global", item.project, "key"));
      await input.call("skill_configs.put", {
        skill: CONFIG_KEY_SKILL, scope: "global", project: item.project, kind: "key",
        blob: wrapConfigKey(configKey, publicKey), schemaVersion: 1, baseVersion: existing?.version ?? 0,
      });
      await input.call("skill_configs.delete", { skill: CONFIG_KEY_SKILL, scope: "global", project: item.project, kind: "key-request" }).catch(() => null);
      enrolled.push(item.project);
    }

    const local = await readLocalEntries(home, input.projectDir, state.settings);
    const localByKey = new Map(local.map(entry => [entryKey(entry.skill, entry.scope, entry.project, entry.kind), entry]));
    const direction = input.direction ?? "both";

    // Pull: remote entries this pass covers (global always, the named project, and remembered projects on disk).
    if (direction !== "push") {
      for (const item of listed.items) {
        if (item.skill === CONFIG_KEY_SKILL || (item.kind !== "private" && item.kind !== "secret")) continue;
        if (item.kind === "secret" && !state.settings.secretSync) continue;
        const key = entryKey(item.skill, item.scope, item.project, item.kind);
        const known = state.entries[key];
        if (known && known.version >= item.version) continue;
        const localEntry = localByKey.get(key);
        const localChanged = localEntry !== undefined && (!known || hashOf(localEntry.content) !== known.hash);
        if (localChanged && known) { conflicts.push(key); continue; }
        if (item.scope === "project" && !state.projects[item.project]) continue;
        const dir = item.scope === "global"
          ? join(home, ".agents", "skills-config", item.skill)
          : join(state.projects[item.project]!, ".agents", "skills-config", item.skill);
        const got = await input.call("skill_configs.get", { skill: item.skill, scope: item.scope, project: item.project, kind: item.kind }).catch(() => null);
        if (!got || typeof got.blob !== "string") continue;
        let bundle: Buffer;
        try { bundle = decryptConfigBlob(configKey, key, got.blob); } catch { refused.push(`${key} (cannot decrypt; run frely item config-sync recover on a device with the local files)`); continue; }
        if (localChanged && !known) {
          // First contact and both sides have content: keep the local file, surface the conflict, upload wins next pass only after the user looks.
          conflicts.push(key);
          state.entries[key] = { version: item.version, hash: hashOf(bundle) };
          continue;
        }
        await writeLocalEntry(dir, bundle);
        state.entries[key] = { version: item.version, hash: hashOf(bundle) };
        downloaded.push(key);
        localByKey.set(key, { skill: item.skill, scope: item.scope, project: item.project, kind: item.kind as ConfigKind, dir, content: bundle });
      }
    }

    // Push: local entries that changed since the last synced hash (or were never synced).
    if (direction !== "pull") {
      for (const entry of local) {
        const key = entryKey(entry.skill, entry.scope, entry.project, entry.kind);
        const known = state.entries[key];
        const hash = hashOf(entry.content);
        if (known && known.hash === hash && !input.recover) continue;
        const blob = encryptConfigBlob(configKey, key, entry.content);
        try { assertBlobWithinCap(blob, `${entry.skill} ${entry.scope} ${entry.kind} config`); }
        catch (error) { refused.push(error instanceof Error ? error.message : String(error)); continue; }
        const baseVersion = remote.get(key)?.version ?? known?.version ?? 0;
        const result = await input.call("skill_configs.put", {
          skill: entry.skill, scope: entry.scope, project: entry.project, kind: entry.kind,
          blob, schemaVersion: 1, baseVersion,
        }).catch((error: unknown) => ({ error: error instanceof Error ? error.message : String(error) }));
        if ("error" in result) { refused.push(`${key}: ${result.error}`); continue; }
        if (result.conflicted === true) { conflicts.push(key); continue; }
        state.entries[key] = { version: Number(result.version ?? baseVersion + 1), hash };
        uploaded.push(key);
      }
    }

    await writeConfigSyncState(home, state);
    const after = parseList(await input.call("skill_configs.list", {}).catch(() => null));
    return {
      synced: true, uploaded, downloaded, conflicts, refused, enrolled,
      waitingForKey: false, totalBytes: after?.totalBytes ?? listed.totalBytes, limitBytes: SKILL_CONFIG_LIMIT_BYTES,
    };
  } finally {
    running = false;
  }
}

/** Watches the global skills-config folder and runs a debounced pass after changes (daemon use). */
export function watchSkillConfigs(input: {
  readonly call: CloudToolCaller;
  readonly home?: string;
  readonly log?: (message: string) => void;
  readonly debounceMs?: number;
}): () => void {
  const home = input.home ?? homedir();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const schedule = () => {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void syncSkillConfigs({ call: input.call, home }).then(result => {
        if (result.uploaded.length + result.downloaded.length + result.conflicts.length + result.refused.length > 0) {
          input.log?.(`skill_configs.synced uploaded=${result.uploaded.length} downloaded=${result.downloaded.length} conflicts=${result.conflicts.length} refused=${result.refused.length}`);
        }
      }).catch(() => undefined);
    }, input.debounceMs ?? 5_000);
    timer.unref?.();
  };
  // fs.watch on a folder that may not exist yet: poll for it, then watch recursively where supported.
  let watcher: { close(): void } | undefined;
  const tryWatch = async () => {
    if (closed || watcher) return;
    try {
      const { watch } = await import("node:fs");
      watcher = watch(join(home, ".agents", "skills-config"), { recursive: true }, schedule);
    } catch { /* folder absent; the periodic daemon pass still syncs */ }
  };
  void tryWatch();
  const retry = setInterval(() => void tryWatch(), 60_000);
  retry.unref?.();
  schedule();
  return () => { closed = true; clearTimeout(timer); clearInterval(retry); watcher?.close(); };
}
