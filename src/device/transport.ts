export type DeviceTransportKind = "cloudflare_do" | "relay";

export interface DeviceTransportGrant {
  kind: DeviceTransportKind;
  websocketUrl: string;
  accessToken: string;
  expiresAt: string;
  /** Which public entry this address is (for example "dmit-la" or "direct"); absent for the single-address grants of older relays. */
  entry?: string;
  /**
   * Where to open the TCP connection ("host:port", e.g. an edge's IP and forwarding port). The URL's host stays the TLS name and the Host header,
   * so an edge that only forwards TCP needs no certificate or DNS name of its own. Absent means connect to the URL's host.
   */
  address?: string;
}

/** What tells two grants of one list apart: the entry when there is one, else the kind. */
export function transportKey(transport: Pick<DeviceTransportGrant, "kind" | "entry">): string {
  return transport.entry ? `${transport.kind}:${transport.entry}` : transport.kind;
}

export function isDeviceTransportKind(value: unknown): value is DeviceTransportKind {
  return value === "cloudflare_do" || value === "relay";
}

/** `preferred` is a kind (as before) or a {@link transportKey}. */
export function selectDeviceTransport(
  transports: readonly DeviceTransportGrant[],
  preferred?: string,
): DeviceTransportGrant {
  if (transports.length === 0) throw new Error("Frely returned no supported Device transport.");
  if (preferred) {
    const selected = transports.find((transport) => transportKey(transport) === preferred) ?? transports.find((transport) => transport.kind === preferred);
    if (selected) return selected;
  }
  return transports[0]!;
}

/** The key of the entry after `currentKey` in the list, or undefined at the end. */
export function nextDeviceTransportKey(transports: readonly DeviceTransportGrant[], currentKey: string): string | undefined {
  const index = transports.findIndex((transport) => transportKey(transport) === currentKey);
  return index >= 0 && index + 1 < transports.length ? transportKey(transports[index + 1]!) : undefined;
}

export function nextDeviceTransportKind(
  transports: readonly DeviceTransportGrant[],
  current: DeviceTransportKind,
): DeviceTransportKind | undefined {
  const index = transports.findIndex((transport) => transport.kind === current);
  if (index < 0) return undefined;
  for (let i = index + 1; i < transports.length; i++) {
    if (transports[i]!.kind !== current) return transports[i]!.kind;
  }
  return undefined;
}
