import { parse } from "yaml";
import { CloudItemError } from "./cloud-item.js";
import type { SkillSubscriptionChannel } from "./subscription-state.js";

/**
 * A Skill's Frely identity, declared in its SKILL.md frontmatter:
 *
 * ```yaml
 * metadata:
 *   frely:
 *     ref: username/skill-name   # the marketplace name it publishes as
 *     channel: stable            # optional; the channel subscribers follow by default
 * ```
 *
 * This is the input a `publish --frely` flow (skillcraft / sync-skill-repo) reads before packaging: `ref` gives
 * the slug for `skills.publish` and must match the account publishing it, `channel` is the channel a publish
 * targets and the default for `skills.subscriptions.set`. Parsing only — publishing itself stays in publish.ts.
 */
export interface FrelySkillIdentity {
  readonly ref: string;
  readonly username: string;
  readonly slug: string;
  readonly channel: SkillSubscriptionChannel;
}

const REF = /^([A-Za-z0-9][A-Za-z0-9-]{0,63})\/([a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?)$/u;

/** The identity a SKILL.md declares, or null when it declares none. A malformed declaration is an error, not null. */
export function parseFrelySkillIdentity(skillMarkdown: string): FrelySkillIdentity | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(skillMarkdown);
  if (match === null) return null;
  let data: unknown;
  try { data = parse(match[1]!); } catch { return null; }
  const root = data !== null && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : null;
  const metadata = root?.metadata !== null && typeof root?.metadata === "object" && !Array.isArray(root?.metadata)
    ? root.metadata as Record<string, unknown> : null;
  if (metadata === null || metadata.frely === undefined) return null;
  const frely = metadata.frely !== null && typeof metadata.frely === "object" && !Array.isArray(metadata.frely)
    ? metadata.frely as Record<string, unknown> : null;
  if (frely === null) throw new CloudItemError("input_invalid", "SKILL.md metadata.frely must be a mapping with ref and channel.");
  for (const key of Object.keys(frely)) {
    if (key !== "ref" && key !== "channel") throw new CloudItemError("input_invalid", `SKILL.md metadata.frely.${key} is not a Frely identity field.`);
  }
  const ref = typeof frely.ref === "string" ? frely.ref.trim() : "";
  const parts = REF.exec(ref);
  if (parts === null) {
    throw new CloudItemError("input_invalid", "SKILL.md metadata.frely.ref must be username/skill-name, for example ada/review.");
  }
  const channel = frely.channel === undefined ? "stable" : frely.channel;
  if (channel !== "stable" && channel !== "beta") {
    throw new CloudItemError("input_invalid", "SKILL.md metadata.frely.channel must be stable or beta.");
  }
  return { ref, username: parts[1]!, slug: parts[2]!, channel };
}
