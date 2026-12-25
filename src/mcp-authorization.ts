import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { ensureDefaultWorkspace } from "./default-workspace.js";
import { readWorkspaceState } from "./runtime/workspace-registry.js";
import { requireLogin, openVerificationUrl } from "./auth.js";
import { credentialStore } from "./credential-store.js";
import { ensureCredentialDirectory, readPrivateFile, writePrivateFile } from "./credential-file.js";
import { ensureDevice, relayFetch, resetDeviceRegistration } from "./device/control.js";
import { identityFromPrivateKey } from "./device/identity.js";

export const MCP_DEFAULT_DAYS = 90;
export const MCP_MAX_DAYS = 365;
const SERVICE = "frely-cli-mcp-authorization-v1";
const ENDPOINT = "/api/user/device-relay/mcp";
const RECOVERABLE_CODES = new Set(["mcp_authorization_not_found", "mcp_authorization_invalid", "device_not_found", "device_revoked"]);

/** The relay answered that this computer's saved authorization (or its device) no longer exists there; setting up again is the only way forward. */
export function isStaleAuthorizationError(error: unknown): boolean {
  return error instanceof McpAuthorizationError && RECOVERABLE_CODES.has(error.code);
}

export class McpAuthorizationError extends Error {
  constructor(public readonly code: string, public readonly status: number, message: string) {
    super(message);
    this.name = "McpAuthorizationError";
  }
}
export interface McpAuthorizationView {
  id: string; deviceId: string; keyThumbprint: string; workspace: string; days: number;
  approvalDeadline: string; approvedAt: string | null; expiresAt: string | null;
  status: "pending" | "active" | "expired" | "revoked";
}
export interface McpMetadata { version: 1; relayUrl: string; mcpResource: string; userId: string; grant: McpAuthorizationView }
interface McpSecret { version: 1; privateKeyPem: string; metadata: McpMetadata }
export interface McpAuthorization extends McpMetadata { mcpUrl: string; sign(message: string): string }
export interface McpPreset { privateKeyPem: string; preapproval: string }
/** Generate the device MCP key ahead of setup so an email-code preapproval can be bound to it. */
export function generateMcpKey(): { privateKeyPem: string; keyThumbprint: string } {
  const privateKeyPem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return { privateKeyPem, keyThumbprint: identityFromPrivateKey(privateKeyPem).keyThumbprint };
}
export function parseMcpDays(input?: string | number): number {
  const value = input === undefined ? MCP_DEFAULT_DAYS : typeof input === "string" && /^\d{1,3}$/u.test(input) ? Number(input) : input;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MCP_MAX_DAYS) throw new Error("MCP authorization must be 1 to 365 whole days.");
  return value;
}
export function mcpMetadataPath(): string { return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely", "mcp-v1", "authorization.json"); }
/** The metadata file was read but its content is unusable; unsafe permissions and IO errors are not this. */
export class McpConfigInvalidError extends Error {
  constructor(public readonly reason: "legacy_url" | "malformed") {
    super(reason === "legacy_url" ? "MCP configuration was written by an older CLI (per-device MCP URL)." : "MCP configuration is invalid.");
    this.name = "McpConfigInvalidError";
  }
}
export async function inspectMcpMetadata(): Promise<McpMetadata | null> {
  const raw = await readPrivateFile(mcpMetadataPath());
  if (!raw) return null;
  let value: McpMetadata;
  try { value = JSON.parse(raw) as McpMetadata; } catch { throw new McpConfigInvalidError("malformed"); }
  if (!value || typeof value !== "object" || value.version !== 1 || typeof value.relayUrl !== "string" || typeof value.mcpResource !== "string" || typeof value.userId !== "string") throw new McpConfigInvalidError("malformed");
  try { value.mcpResource = validateMcpResource(value.mcpResource); }
  catch { throw new McpConfigInvalidError(/\/mcp\/drd_[a-f0-9]{32}\/?$/u.test(value.mcpResource) ? "legacy_url" : "malformed"); }
  try { value.grant = validateView(value.grant); } catch { throw new McpConfigInvalidError("malformed"); }
  return value;
}
/**
 * Like inspectMcpMetadata, but moves invalid content aside (kept for inspection) and reports it as
 * unconfigured, so `frely link on` can set up again instead of failing on the same file forever.
 */
export async function inspectMcpMetadataOrQuarantine(notify: (message: string) => void): Promise<McpMetadata | null> {
  try { return await inspectMcpMetadata(); }
  catch (error) {
    if (!(error instanceof McpConfigInvalidError)) throw error;
    const backup = `${mcpMetadataPath()}.invalid-${new Date().toISOString().replace(/[:.]/gu, "-")}`;
    await rename(mcpMetadataPath(), backup);
    notify(`${error.message} Moved it to ${backup}.\n`);
    return null;
  }
}
async function writeMetadata(metadata: McpMetadata): Promise<void> {
  const path = mcpMetadataPath();
  await ensureCredentialDirectory(dirname(path), true);
  await writePrivateFile(path, JSON.stringify(metadata) + "\n");
}
const account = (metadata: McpMetadata) => `${new URL(metadata.relayUrl).origin}|${metadata.userId}|${metadata.grant.id}`;

export async function clearMcpAuthorization(metadata: McpMetadata): Promise<void> {
  await credentialStore.deletePassword(SERVICE, account(metadata));
  await unlink(mcpMetadataPath()).catch(() => undefined);
}

/**
 * An authorization saved for another account or relay (e.g. before the server was reset and the user signed up again)
 * can never be used by the signed-in account. Clears it, and the device registration it came with, and returns null
 * so the caller sets up again instead of failing with "belongs to a different account" forever.
 */
export async function discardForeignMcpAuthorization(metadata: McpMetadata | null, notify: (message: string) => void): Promise<McpMetadata | null> {
  if (!metadata) return null;
  // The account login and the device MCP authorization are separate credentials. When the account
  // login cannot be checked (dead refresh token, outage), the saved authorization is kept: only a
  // login that succeeds and names another account proves it foreign. The relay still verifies the
  // device key and grant itself, so keeping it grants nothing the relay has not already approved.
  const auth = await requireLogin().catch(() => null);
  if (!auth) return metadata;
  if (metadata.relayUrl === auth.config.relayUrl && metadata.userId === auth.user.id) return metadata;
  await clearMcpAuthorization(metadata);
  await resetDeviceRegistration();
  notify("The saved MCP authorization belongs to a different account. Cleared it.\n");
  return null;
}

export async function loadMcpAuthorization(): Promise<McpAuthorization | null> {
  const metadata = await inspectMcpMetadata();
  if (!metadata) return null;
  const raw = await credentialStore.getPassword(SERVICE, account(metadata));
  if (!raw) throw new Error("MCP secure credential is unavailable. Run frely link on --days 90 to renew; no replacement key was generated.");
  const value = JSON.parse(raw) as McpSecret;
  if (value.version !== 1 || JSON.stringify(value.metadata) !== JSON.stringify(metadata) || typeof value.privateKeyPem !== "string") throw new Error("MCP credential does not match its authorization.");
  const identity = identityFromPrivateKey(value.privateKeyPem);
  if (identity.keyThumbprint !== metadata.grant.keyThumbprint) throw new Error("MCP private key does not match its authorization.");
  return { ...metadata, mcpUrl: metadata.mcpResource, sign: (message) => identity.signMessage(message) };
}

/** The launch workspace of the authorization, or any workspace the owner registered (including a chosen primary): changing the primary never needs a new authorization. */
async function workspaceServed(workspace: string, launch: string): Promise<boolean> {
  const path = await realpath(resolve(workspace));
  return path === launch || (await readWorkspaceState(launch).catch(() => null))?.workspaces.includes(path) === true;
}

/** Local checks only (no web app): the stored authorization exists, is unexpired and matches the workspace. */
export async function requireLocalMcpAuthorization(workspace?: string): Promise<McpAuthorization> {
  const authorization = await loadMcpAuthorization();
  if (!authorization) throw new Error("MCP is not enabled. Run frely link on.");
  assertMcpActive(authorization.grant);
  if (workspace !== undefined && !await workspaceServed(workspace, authorization.grant.workspace)) throw new Error("Workspace is not one this device serves. Add it with frely link workspace add <path> (--primary to make it the primary workspace).");
  return authorization;
}

const DEFINITIVE_AUTHORIZATION_FAILURES = [
  "MCP_AUTHORIZATION_EXPIRED", "MCP authorization changed", "MCP authorization belongs to a different account",
  "Frely login expired", "No Frely login is stored", "No Frely login is configured", "Legacy credentials require a new basic login", "Workspace is not one this device serves", "MCP is not enabled",
];

const LOGIN_FAILURES = ["Frely login expired", "No Frely login is stored", "No Frely login is configured", "Legacy credentials require a new basic login"];

/** A definitive failure of the login itself (not of the MCP authorization): `frely login` on this computer fixes it. */
export function isLoginFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return LOGIN_FAILURES.some((prefix) => message.startsWith(prefix));
}

/**
 * The server refused to renew this computer's login (as opposed to no login being stored: the owner signed out here, or never signed in).
 * Remote control keeps running through it: the relay checks the device key and the MCP authorization itself, at connect and every 30 s after.
 */
export function isLoginRefusedByServer(error: unknown): boolean {
  return (error instanceof Error ? error.message : String(error)).startsWith("Frely login expired");
}

/** True only when the web app answered that this login or authorization is no longer valid; outages and network errors are not. */
export function isDefinitiveAuthorizationFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return DEFINITIVE_AUTHORIZATION_FAILURES.some((prefix) => message.startsWith(prefix));
}

export async function requireMcpAuthorization(workspace?: string): Promise<McpAuthorization> {
  const authorization = await loadMcpAuthorization();
  if (!authorization) throw new Error("MCP is not enabled. Run frely link on.");
  assertMcpActive(authorization.grant);
  if (workspace !== undefined && !await workspaceServed(workspace, authorization.grant.workspace)) throw new Error("Workspace is not one this device serves. Add it with frely link workspace add <path> (--primary to make it the primary workspace).");
  const auth = await requireLogin();
  if (authorization.relayUrl !== auth.config.relayUrl || authorization.userId !== auth.user.id) throw new Error("MCP authorization belongs to a different account.");
  const response = await relayFetch(auth.config.relayUrl, auth.credential, `${ENDPOINT}?requestId=${authorization.grant.id}`, { method: "GET" });
  const { grant: current, mcpResource } = await readViewWithResource(response);
  assertMcpActive(current);
  if (JSON.stringify(current) !== JSON.stringify(authorization.grant)) throw new Error("MCP authorization changed. Run frely link on --days 90 to renew.");
  // The relay owns the address; the stored copy is only a cache, so follow the relay when it moves.
  if (mcpResource && mcpResource !== authorization.mcpResource) return await refreshMcpResource(authorization, mcpResource);
  return authorization;
}

async function refreshMcpResource(authorization: McpAuthorization, mcpResource: string): Promise<McpAuthorization> {
  const { sign, mcpUrl: _mcpUrl, ...previous } = authorization;
  const metadata: McpMetadata = { ...previous, mcpResource };
  const raw = await credentialStore.getPassword(SERVICE, account(previous));
  if (!raw) throw new Error("MCP secure credential is unavailable. Run frely link on --days 90 to renew; no replacement key was generated.");
  const secret = JSON.parse(raw) as McpSecret;
  await credentialStore.setPassword(SERVICE, account(metadata), JSON.stringify({ ...secret, metadata } satisfies McpSecret));
  await writeMetadata(metadata);
  return { ...metadata, mcpUrl: mcpResource, sign };
}

export async function setupMcpAuthorization(workspaceInput: string, daysInput?: string | number, renew = false,
  notify?: (value: { verificationUri: string; keyThumbprint: string; days: number }) => void | Promise<void>,
  preset?: McpPreset): Promise<McpAuthorization> {
  const days = parseMcpDays(daysInput);
  const workspace = await realpath(resolve(workspaceInput));
  if (/[\x00-\x1f\x7f]/u.test(workspace)) throw new Error("MCP workspace contains control characters.");
  const auth = await requireLogin();
  const old = await inspectMcpMetadata();
  if (!renew && old?.relayUrl === auth.config.relayUrl && old.userId === auth.user.id && old.grant.workspace === workspace
    && old.grant.status === "active" && Date.parse(old.grant.expiresAt ?? "") > Date.now()) {
    try {
      return await requireMcpAuthorization(workspace);
    } catch (error) {
      if (!isStaleAuthorizationError(error)) throw error;
      await clearMcpAuthorization(old);
      await resetDeviceRegistration();
    }
  }
  // Secure storage belongs to MCP setup, not basic login, status, Network or installation.
  const probe = "probe:" + randomUUID();
  await credentialStore.setPassword(SERVICE, probe, probe);
  try { if (await credentialStore.getPassword(SERVICE, probe) !== probe) throw new Error("MCP secure storage readback failed."); }
  finally { if (!await credentialStore.deletePassword(SERVICE, probe)) throw new Error("MCP secure storage deletion failed."); }
  const device = await ensureDevice();
  const privateKeyPem = preset?.privateKeyPem ?? generateMcpKey().privateKeyPem;
  const identity = identityFromPrivateKey(privateKeyPem);
  const issuedAt = new Date().toISOString();
  const nonce = randomBytes(24).toString("base64url");
  const signature = identity.signMessage(JSON.stringify(["frely.mcp.request.v2", device.deviceId, identity.keyThumbprint, days, workspace, issuedAt, nonce]));
  const response = await relayFetch(auth.config.relayUrl, auth.credential, ENDPOINT, { method: "POST", body: JSON.stringify({ action: "request",
    deviceId: device.deviceId, publicKeySpki: identity.publicKeySpki, keyThumbprint: identity.keyThumbprint,
    days, workspace, issuedAt, nonce, signature, ...(preset ? { preapproval: preset.preapproval } : {}) }) });
  const requested = await readRequest(response);
  const pending = requested.grant;
  const approvedByEmailCode = preset !== undefined && pending.status === "active";
  if ((pending.status !== "pending" && !approvedByEmailCode) || pending.days !== days || pending.workspace !== workspace || pending.deviceId !== device.deviceId || pending.keyThumbprint !== identity.keyThumbprint) throw new Error("MCP approval response does not match this request.");
  let metadata: McpMetadata = { version: 1, relayUrl: auth.config.relayUrl, mcpResource: requested.mcpResource, userId: auth.user.id, grant: pending };
  const save = () => credentialStore.setPassword(SERVICE, account(metadata), JSON.stringify({ version: 1, privateKeyPem, metadata } satisfies McpSecret));
  await save(); // Preserve the generated key before asking the user to approve it.
  if (approvedByEmailCode) {
    await writeMetadata(metadata);
    if (old && old.grant.id !== pending.id) await credentialStore.deletePassword(SERVICE, account(old));
    const enabled = await loadMcpAuthorization();
    if (!enabled) throw new Error("MCP authorization could not be loaded.");
    return enabled;
  }
  const verificationUri = mcpVerificationUri(auth.config.relayUrl, requested.verificationUri);
  await notify?.({ verificationUri, keyThumbprint: identity.keyThumbprint, days });
  openVerificationUrl(verificationUri);
  while (Date.now() < Date.parse(pending.approvalDeadline)) {
    const result = await relayFetch(auth.config.relayUrl, auth.credential, `${ENDPOINT}?requestId=${pending.id}`, { method: "GET" });
    const current = await readView(result);
    if (current.id !== pending.id || current.deviceId !== device.deviceId || current.keyThumbprint !== identity.keyThumbprint || current.workspace !== workspace || current.days !== days) throw new Error("MCP authorization binding changed.");
    if (current.status === "active") {
      metadata = { ...metadata, grant: current };
      await save();
      await writeMetadata(metadata);
      if (old && old.grant.id !== current.id) await credentialStore.deletePassword(SERVICE, account(old));
      const enabled = await loadMcpAuthorization();
      if (!enabled) throw new Error("MCP authorization could not be loaded.");
      return enabled;
    }
    if (current.status !== "pending") throw new Error("MCP approval was denied or expired.");
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error("MCP approval expired. Run frely link on.");
}

const LINK_KEY_SERVICE = "frely-cli-link-key-v1";
const linkKeyAccount = (relayUrl: string, userId: string, deviceId: string) => `${new URL(relayUrl).origin}|${userId}|${deviceId}`;

/**
 * Registers the key this computer will use when the web turns remote control on for it (tri-state `null` to `true`), together with the
 * workspace it will serve (the home directory). The private key never leaves this computer; the relay only sees the public key and a
 * signature that proves possession. Idempotent: the same key is registered again on every start of the standby service.
 */
export async function registerLinkKey(): Promise<void> {
  const auth = await requireLogin();
  const device = await ensureDevice();
  const account = linkKeyAccount(auth.config.relayUrl, auth.user.id, device.deviceId);
  let privateKeyPem = await credentialStore.getPassword(LINK_KEY_SERVICE, account);
  if (!privateKeyPem) {
    privateKeyPem = generateMcpKey().privateKeyPem;
    await credentialStore.setPassword(LINK_KEY_SERVICE, account, privateKeyPem);
  }
  const identity = identityFromPrivateKey(privateKeyPem);
  // A device that already has a device MCP grant keeps serving that workspace; a new one serves ~/Frely.
  const workspace = await realpath((await inspectMcpMetadata().catch(() => null))?.grant.workspace ?? await ensureDefaultWorkspace());
  const issuedAt = new Date().toISOString();
  const nonce = randomBytes(24).toString("base64url");
  const signature = identity.signMessage(JSON.stringify(["frely.link.register.v1", device.deviceId, identity.keyThumbprint, workspace, issuedAt, nonce]));
  const response = await relayFetch(auth.config.relayUrl, auth.credential, ENDPOINT, { method: "POST", body: JSON.stringify({ action: "link-register",
    deviceId: device.deviceId, publicKeySpki: identity.publicKeySpki, keyThumbprint: identity.keyThumbprint, workspace, issuedAt, nonce, signature }) });
  if (!response.ok) await throwMcpAuthorizationError(response);
}

/**
 * Picks up the lease the web approved for the registered key and saves it as this computer's device MCP authorization, exactly as
 * `frely link on` would. Returns false when the web has not enabled remote control (or this computer already has an active lease).
 */
/**
 * Asks the relay what the web did to this computer's remote link: `"claimed"` (a lease the web approved was saved), `"locked"` (the web turned
 * remote control off, so the caller writes the local lock) or `"none"`. The relay is asked even while a lease is active, because that is when
 * a web "off" has to reach a running service. An older relay never answers `locked`, which reads as `none`.
 */
export type LinkClaimResult = "claimed" | "locked" | "none";

export async function claimLinkAuthorization(): Promise<LinkClaimResult> {
  const auth = await requireLogin();
  const existing = await inspectMcpMetadata().catch(() => null);
  const device = await ensureDevice();
  const response = await relayFetch(auth.config.relayUrl, auth.credential, ENDPOINT, { method: "POST", body: JSON.stringify({ action: "link-claim", deviceId: device.deviceId }) });
  if (!response.ok) await throwMcpAuthorizationError(response);
  const payload = await response.json() as Record<string, unknown>;
  if (payload.status === "locked") return "locked";
  if (payload.status !== "enabled") return "none";
  if (existing && existing.relayUrl === auth.config.relayUrl && existing.userId === auth.user.id && existing.grant.status === "active" && Date.parse(existing.grant.expiresAt ?? "") > Date.now()) return "none";
  const privateKeyPem = await credentialStore.getPassword(LINK_KEY_SERVICE, linkKeyAccount(auth.config.relayUrl, auth.user.id, device.deviceId));
  if (!privateKeyPem) return "none";
  const grant = validateView(payload.authorization);
  const identity = identityFromPrivateKey(privateKeyPem);
  if (grant.status !== "active" || grant.deviceId !== device.deviceId || grant.keyThumbprint !== identity.keyThumbprint) throw new Error("The remote control lease does not match this computer's key.");
  const metadata: McpMetadata = { version: 1, relayUrl: auth.config.relayUrl, mcpResource: validateMcpResource(payload.mcpResource), userId: auth.user.id, grant };
  await credentialStore.setPassword(SERVICE, account(metadata), JSON.stringify({ version: 1, privateKeyPem, metadata } satisfies McpSecret));
  await writeMetadata(metadata);
  if (existing && existing.grant.id !== grant.id) await credentialStore.deletePassword(SERVICE, account(existing));
  return "claimed";
}

export async function revokeMcpAuthorization(notify: (message: string) => void = () => undefined): Promise<void> {
  // An authorization of another account cannot be revoked from this login; it is cleared locally instead.
  const metadata = await discardForeignMcpAuthorization(await inspectMcpMetadataOrQuarantine(notify), notify);
  if (!metadata) return;
  const auth = await requireLogin();
  const response = await relayFetch(auth.config.relayUrl, auth.credential, ENDPOINT, { method: "POST", body: JSON.stringify({ action: "revoke", requestId: metadata.grant.id }) });
  if (!response.ok) throw new Error("Remote MCP revocation was not confirmed.");
  // Retain metadata on cleanup failure so status/cleanup remain possible.
  await credentialStore.deletePassword(SERVICE, account(metadata));
  await unlink(mcpMetadataPath());
}
/**
 * `frely link off` on the server: revoke this computer's lease and lock it (tri-state `false`), so the web cannot turn remote control on again.
 * Works for a computer without a lease too. The saved lease and its key are removed afterwards; a failure keeps them so the command can be run again.
 */
export async function lockLinkOnServer(notify: (message: string) => void = () => undefined): Promise<void> {
  const metadata = await discardForeignMcpAuthorization(await inspectMcpMetadataOrQuarantine(notify), notify);
  const auth = await requireLogin().catch(() => null);
  if (!auth) { if (metadata) { await clearMcpAuthorization(metadata); } return; }
  const device = await ensureDevice();
  const response = await relayFetch(auth.config.relayUrl, auth.credential, ENDPOINT, { method: "POST", body: JSON.stringify({ action: "link-disable", deviceId: device.deviceId }) });
  if (!response.ok) throw new Error("Frely did not confirm turning remote control off. It is off on this computer; run frely link off again to tell Frely.");
  if (metadata) await clearMcpAuthorization(metadata);
}
export function assertMcpActive(view: McpAuthorizationView, now = Date.now()): void {
  if (view.status !== "active" || !view.expiresAt || !Number.isFinite(Date.parse(view.expiresAt)) || Date.parse(view.expiresAt) <= now) {
    throw new Error("MCP_AUTHORIZATION_EXPIRED: run frely link on to renew. Basic features remain available.");
  }
}
function validateView(input: unknown): McpAuthorizationView {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("MCP authorization response is invalid.");
  const value = input as McpAuthorizationView;
  if (!/^mca_[a-f0-9]{32}$/u.test(value.id) || !/^drd_[a-f0-9]{32}$/u.test(value.deviceId) || typeof value.workspace !== "string"
    || !/^[A-Za-z0-9_-]{43}$/u.test(value.keyThumbprint) || !["pending", "active", "expired", "revoked"].includes(value.status)
    || !Number.isFinite(Date.parse(value.approvalDeadline))) throw new Error("MCP authorization response is invalid.");
  parseMcpDays(value.days);
  if (value.approvedAt !== null || value.expiresAt !== null) {
    if (typeof value.approvedAt !== "string" || typeof value.expiresAt !== "string"
      || Date.parse(value.expiresAt) - Date.parse(value.approvedAt) !== value.days * 86_400_000) throw new Error("MCP authorization dates are invalid.");
  }
  return { id: value.id, deviceId: value.deviceId, workspace: value.workspace, keyThumbprint: value.keyThumbprint,
    days: value.days, approvalDeadline: value.approvalDeadline, approvedAt: value.approvedAt, expiresAt: value.expiresAt, status: value.status };
}
// One account-level URL reaches every MCP-enabled device; tools select a device by argument.
// "/mcp" is current; "/mcp/devices" is kept for configurations written before the move.
const DEVICE_MCP_PATHS = ["/mcp", "/mcp/devices"];
function validateMcpResource(input: unknown): string {
  if (typeof input !== "string" || input.length > 4096) throw new Error("MCP resource URL is invalid.");
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("MCP resource URL is invalid."); }
  const loopbackHttp = url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(url.hostname);
  if ((url.protocol !== "https:" && !loopbackHttp) || url.username || url.password || url.search || url.hash || !DEVICE_MCP_PATHS.includes(url.pathname)) {
    throw new Error("MCP resource URL is invalid.");
  }
  return url.toString();
}
/**
 * The approval link the relay chose (`/device?g=<code>`), kept only when it is this relay's `/device` page with exactly an eight-letter code.
 * Anything else means the relay is not one this CLI can work with.
 */
export function mcpVerificationUri(relayUrl: string, offered: unknown): string {
  if (typeof offered === "string") {
    try {
      const url = new URL(offered), relay = new URL(relayUrl);
      const keys = [...url.searchParams.keys()];
      if (url.origin === relay.origin && url.pathname === "/device" && !url.hash && !url.username && !url.password && keys.length === 1 && keys[0] === "g" && /^[A-HJ-NP-Z]{8}$/u.test(url.searchParams.get("g") ?? "")) return url.toString();
    } catch { /* Falls through to the error. */ }
  }
  throw new Error("Frely did not return a usable approval link. Update frely-cli and try again.");
}
async function readRequest(response: Response): Promise<{ grant: McpAuthorizationView; mcpResource: string; verificationUri?: unknown }> {
  if (!response.ok) await throwMcpAuthorizationError(response);
  const payload = await response.json();
  const grant = validateView(payload);
  const record = payload as Record<string, unknown>;
  return { grant, mcpResource: validateMcpResource(record.mcpResource), verificationUri: record.verificationUri };
}
async function readView(response: Response): Promise<McpAuthorizationView> {
  return (await readViewWithResource(response)).grant;
}
// Older relays omit mcpResource from the query response; an absent or invalid value keeps the stored one.
async function readViewWithResource(response: Response): Promise<{ grant: McpAuthorizationView; mcpResource?: string }> {
  if (!response.ok) await throwMcpAuthorizationError(response);
  const payload = await response.json();
  const grant = validateView(payload);
  try { return { grant, mcpResource: validateMcpResource((payload as Record<string, unknown>).mcpResource) }; }
  catch { return { grant }; }
}

async function throwMcpAuthorizationError(response: Response): Promise<never> {
  let payload: unknown = null;
  try { payload = await response.json(); } catch { /* keep the status-only fallback */ }
  const record = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  const error = record.error && typeof record.error === "object" && !Array.isArray(record.error)
    ? record.error as Record<string, unknown> : record;
  const code = typeof error.code === "string" ? error.code : `http_${response.status}`;
  const message = typeof error.message === "string" ? error.message : `MCP authorization request failed (HTTP ${response.status}).`;
  throw new McpAuthorizationError(code, response.status, message);
}
/** After sign-in: the preapproval the browser signed together with the device-code approval, or null when there is none. */
export async function takeDeviceCodeMcpPreapproval(userCode: string): Promise<string | null> {
  const auth = await requireLogin();
  const response = await relayFetch(auth.config.relayUrl, auth.credential, "/api/auth/device/mcp", { method: "POST", body: JSON.stringify({ action: "take", userCode }) });
  if (!response.ok) return null;
  const value = await response.json().catch(() => null) as { preapproval?: unknown } | null;
  return typeof value?.preapproval === "string" ? value.preapproval : null;
}
