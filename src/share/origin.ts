/** Who created a share: an AI client through the `port_share` tool, the owner on the Frely web page, or a `frely service share` command. */
export type ShareOrigin = "agent" | "owner" | "cli";

export function isShareOrigin(value: unknown): value is ShareOrigin {
  return value === "agent" || value === "owner" || value === "cli";
}
