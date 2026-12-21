export const DEVICE_RELAY_PROTOCOL = "frely.device-relay.v1" as const;
export const DEVICE_RELAY_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const DEVICE_RELAY_DEFAULT_MAX_INFLIGHT = 64;

export type DeviceRelayRequest = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "request";
  id: string;
  method: "mcp" | "provider";
  authorizationId?: string;
  /** Enabled MCP toolsets on the authorization (relay server -> device). Absent means ["workspace"] (older relays). */
  toolsets?: string[];
  /** Device-local MCP servers the owner enabled on the authorization (relay server -> device). Absent means none. */
  localMcps?: string[];
  /**
   * Local skill access on the authorization (relay server -> device). `global: "owner-default"` lets the
   * owner's connection list/read `~/.agents/skills`; `"off"` hides them (shared/team connections, or the
   * owner turned them off). Absent (older relays) means "off", like `localMcps`: a new exposure never
   * switches itself on. `owner` marks the owner's own connection; absent, the device derives it from
   * `global` (only the owner is offered global skills), which fails closed for shared connections.
   * Project skills need no field: they follow the registered-workspace read access the `read` tool has.
   */
  localSkillAccess?: { global: "owner-default" | "off"; owner?: boolean };
  payload: unknown;
};

/** Device -> relay capability report rendered by the web console (plan §6.4). */
export type DeviceRelayCapabilities = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "device_capabilities";
  id: string;
  capabilities: Record<string, unknown>;
};

/** Relay -> device: the owner pressed Upgrade in the web console. Carries no parameters: the device picks the release itself. */
export type DeviceRelayUpgrade = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "upgrade";
  id: string;
};

/** Relay -> device: this relay instance is being replaced. Open a new connection to the same URL first, then close this one. Carries no parameters. */
export type DeviceRelayMigrate = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "migrate";
  id: string;
};

export type DeviceRelayResponse = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "response";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string };
};

export type DeviceRelayCancel = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "cancel";
  id: string;
};

export type DeviceRelayStreamStart = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "stream_start";
  id: string;
  status: number;
  contentType: string;
};

export type DeviceRelayStreamChunk = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "stream_chunk";
  id: string;
  data: string;
};

export type DeviceRelayStreamEnd = {
  protocol: typeof DEVICE_RELAY_PROTOCOL;
  type: "stream_end";
  id: string;
};

export type DeviceRelayMcpDisabled = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "mcp_disabled"; id: string };

export const DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES = 512 * 1024;
/** The longest browser takeover lease the device accepts: two hours, with a minute of slack for clock skew. */
export const DEVICE_RELAY_TAKEOVER_MAX_LEASE_MS = 2 * 60 * 60_000 + 60_000;
export type DeviceRelayTakeoverFrame = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "browser_takeover_frame"; id: string; data: string };
export function isTakeoverJpeg(value: Uint8Array): boolean {
  return value.byteLength >= 4 && value.byteLength <= DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES &&
    value[0] === 0xff && value[1] === 0xd8 && value[value.length - 2] === 0xff && value[value.length - 1] === 0xd9;
}
/** Relay to device: one input for the session `id`; the device re-checks it before it reaches the browser. */
export type DeviceRelayTakeoverInput = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "browser_takeover_input"; id: string; input: Record<string, unknown> };
/** Relay to device: end the session `id`. Device to relay: the session `id` ended on the device. */
export type DeviceRelayTakeoverStop = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "browser_takeover_stop" | "browser_takeover_end"; id: string };
/** One H.264 access unit as the desktop helper made it: 1 flag byte (bit 0 = key frame), 8-byte big-endian time in microseconds, Annex B NAL units. */
export const DEVICE_RELAY_DESKTOP_MAX_FRAME_BYTES = 1024 * 1024;
export type DeviceRelayDesktopFrame = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "desktop_takeover_frame"; id: string; data: string };
export function isDesktopVideoFrame(value: Uint8Array): boolean {
  // Flags, time, then a 4-byte start code.
  return value.byteLength >= 14 && value.byteLength <= DEVICE_RELAY_DESKTOP_MAX_FRAME_BYTES && (value[0]! & 0xfe) === 0 &&
    value[9] === 0 && value[10] === 0 && value[11] === 0 && value[12] === 1;
}
/** Relay to device: one input or settings change for the desktop session `id`; the helper re-checks it. */
export type DeviceRelayDesktopInput = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "desktop_takeover_input"; id: string; input: Record<string, unknown> };
/** Relay to device: end the desktop session `id`. Device to relay: it ended on the device. */
export type DeviceRelayDesktopStop = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "desktop_takeover_stop" | "desktop_takeover_end"; id: string };
export type DeviceRelayOwnerPreview = { protocol: typeof DEVICE_RELAY_PROTOCOL; type: "owner_preview_request" | "owner_preview_result"; id: string; payload: Record<string, unknown> };

export type DeviceRelayEnvelope = DeviceRelayOwnerPreview | DeviceRelayDesktopFrame | DeviceRelayDesktopInput | DeviceRelayDesktopStop | DeviceRelayTakeoverFrame | DeviceRelayTakeoverInput | DeviceRelayTakeoverStop | DeviceRelayMcpDisabled | DeviceRelayRequest | DeviceRelayResponse | DeviceRelayCancel | DeviceRelayStreamStart | DeviceRelayStreamChunk | DeviceRelayStreamEnd | DeviceRelayCapabilities | DeviceRelayUpgrade | DeviceRelayMigrate;

export class DeviceRelayProtocolError extends Error {
  constructor(readonly code: "frame_invalid" | "frame_too_large" | "duplicate_request" | "inflight_limit") {
    super(code);
    this.name = "DeviceRelayProtocolError";
  }
}

export function encodeDeviceRelayEnvelope(envelope: DeviceRelayEnvelope): string {
  validateDeviceRelayEnvelope(envelope);
  const encoded = JSON.stringify(envelope);
  if (Buffer.byteLength(encoded) > DEVICE_RELAY_MAX_FRAME_BYTES) throw new DeviceRelayProtocolError("frame_too_large");
  return encoded;
}

export function decodeDeviceRelayEnvelope(input: Buffer | string): DeviceRelayEnvelope {
  if (Buffer.byteLength(input) > DEVICE_RELAY_MAX_FRAME_BYTES) throw new DeviceRelayProtocolError("frame_too_large");
  let value: unknown;
  try {
    value = JSON.parse(Buffer.isBuffer(input) ? input.toString("utf8") : input);
  } catch {
    throw new DeviceRelayProtocolError("frame_invalid");
  }
  validateDeviceRelayEnvelope(value);
  return value;
}

export function validateDeviceRelayEnvelope(value: unknown): asserts value is DeviceRelayEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DeviceRelayProtocolError("frame_invalid");
  const record = value as Record<string, unknown>;
  if (record.protocol !== DEVICE_RELAY_PROTOCOL || typeof record.type !== "string" || typeof record.id !== "string") throw new DeviceRelayProtocolError("frame_invalid");
  assertRequestId(record.id);
  if (record.type === "request") {
    exactKeys(record, ["protocol", "type", "id", "method", "payload", ...(record.authorizationId !== undefined ? ["authorizationId"] : []), ...(record.toolsets !== undefined ? ["toolsets"] : []), ...(record.localMcps !== undefined ? ["localMcps"] : []), ...(record.localSkillAccess !== undefined ? ["localSkillAccess"] : [])]);
    if (record.authorizationId !== undefined && (record.method !== "mcp" || typeof record.authorizationId !== "string" || !/^mca_[a-f0-9]{32}$/u.test(record.authorizationId))) throw new DeviceRelayProtocolError("frame_invalid");
    if (record.toolsets !== undefined && (record.method !== "mcp" || !isToolsetList(record.toolsets))) throw new DeviceRelayProtocolError("frame_invalid");
    if (record.localMcps !== undefined && (record.method !== "mcp" || !isLocalMcpList(record.localMcps))) throw new DeviceRelayProtocolError("frame_invalid");
    if (record.localSkillAccess !== undefined && (record.method !== "mcp" || !isLocalSkillAccess(record.localSkillAccess))) throw new DeviceRelayProtocolError("frame_invalid");
    if (record.method !== "mcp" && record.method !== "provider") throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "device_capabilities") {
    exactKeys(record, ["protocol", "type", "id", "capabilities"]);
    if (!record.capabilities || typeof record.capabilities !== "object" || Array.isArray(record.capabilities)) throw new DeviceRelayProtocolError("frame_invalid");
    if (Buffer.byteLength(JSON.stringify(record.capabilities)) > 4096) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "upgrade" || record.type === "migrate") {
    exactKeys(record, ["protocol", "type", "id"]);
    return;
  }
  if (record.type === "mcp_disabled") {
    exactKeys(record, ["protocol", "type", "id"]);
    if (!/^mca_[a-f0-9]{32}$/u.test(record.id)) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "cancel") {
    exactKeys(record, ["protocol", "type", "id"]);
    return;
  }
  if (record.type === "owner_preview_request" || record.type === "owner_preview_result") {
    exactKeys(record, ["protocol", "type", "id", "payload"]);
    if (!/^hp_[a-f0-9]{24}$/u.test(record.id) || !record.payload || typeof record.payload !== "object" ||
        Array.isArray(record.payload) || new TextEncoder().encode(JSON.stringify(record.payload)).byteLength > 4096) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "browser_takeover_frame") {
    exactKeys(record, ["protocol", "type", "id", "data"]);
    const data = record.data;
    if (typeof data !== "string" || data.length > Math.ceil(DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES * 4 / 3)) throw new DeviceRelayProtocolError("frame_invalid");
    const bytes = Buffer.from(data, "base64url");
    if (!isTakeoverJpeg(bytes) || bytes.toString("base64url") !== data) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "desktop_takeover_frame") {
    exactKeys(record, ["protocol", "type", "id", "data"]);
    const data = record.data;
    if (typeof data !== "string" || data.length > Math.ceil(DEVICE_RELAY_DESKTOP_MAX_FRAME_BYTES * 4 / 3)) throw new DeviceRelayProtocolError("frame_invalid");
    const bytes = Buffer.from(data, "base64url");
    if (!isDesktopVideoFrame(bytes) || bytes.toString("base64url") !== data) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "desktop_takeover_input") {
    exactKeys(record, ["protocol", "type", "id", "input"]);
    if (!record.input || typeof record.input !== "object" || Array.isArray(record.input) || Buffer.byteLength(JSON.stringify(record.input)) > 4096) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "desktop_takeover_stop" || record.type === "desktop_takeover_end") {
    exactKeys(record, ["protocol", "type", "id"]);
    return;
  }
  if (record.type === "browser_takeover_input") {
    exactKeys(record, ["protocol", "type", "id", "input"]);
    if (!record.input || typeof record.input !== "object" || Array.isArray(record.input) || Buffer.byteLength(JSON.stringify(record.input)) > 4096) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "browser_takeover_stop" || record.type === "browser_takeover_end") {
    exactKeys(record, ["protocol", "type", "id"]);
    return;
  }
  if (record.type === "stream_start") {
    exactKeys(record, ["protocol", "type", "id", "status", "contentType"]);
    if (!Number.isSafeInteger(record.status) || Number(record.status) < 100 || Number(record.status) > 599 || typeof record.contentType !== "string" || record.contentType.length < 1 || record.contentType.length > 128 || !/^[\x20-\x7e]+$/u.test(record.contentType)) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "stream_chunk") {
    exactKeys(record, ["protocol", "type", "id", "data"]);
    if (typeof record.data !== "string" || record.data.length < 1 || record.data.length > 1024 * 1024) throw new DeviceRelayProtocolError("frame_invalid");
    return;
  }
  if (record.type === "stream_end") {
    exactKeys(record, ["protocol", "type", "id"]);
    return;
  }
  if (record.type === "response") {
    if (typeof record.ok !== "boolean") throw new DeviceRelayProtocolError("frame_invalid");
    exactKeys(record, record.ok ? ["protocol", "type", "id", "ok", "payload"] : ["protocol", "type", "id", "ok", "error"]);
    if (!record.ok) {
      if (!record.error || typeof record.error !== "object" || Array.isArray(record.error)) throw new DeviceRelayProtocolError("frame_invalid");
      const error = record.error as Record<string, unknown>;
      exactKeys(error, ["code", "message"]);
      if (typeof error.code !== "string" || error.code.length < 1 || error.code.length > 64 || typeof error.message !== "string" || error.message.length > 512) {
        throw new DeviceRelayProtocolError("frame_invalid");
      }
    }
    return;
  }
  throw new DeviceRelayProtocolError("frame_invalid");
}

function isLocalSkillAccess(value: unknown): value is { global: "owner-default" | "off"; owner?: boolean } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expected = record.owner !== undefined ? ["global", "owner"] : ["global"];
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) return false;
  if (record.global !== "owner-default" && record.global !== "off") return false;
  return record.owner === undefined || typeof record.owner === "boolean";
}

function isLocalMcpList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 32 && new Set(value).size === value.length
    && value.every((item) => typeof item === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/u.test(item));
}

function isToolsetList(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) return false;
  const unique = new Set(value);
  return unique.size === value.length && value.every((item) => typeof item === "string" && /^[a-z][a-z0-9_-]{0,31}$/u.test(item));
}

function assertRequestId(id: string): void {
  if (!/^[A-Za-z0-9_-]{16,96}$/u.test(id)) throw new DeviceRelayProtocolError("frame_invalid");
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const actual = Object.keys(record).sort();
  const expected = [...allowed].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) throw new DeviceRelayProtocolError("frame_invalid");
}
