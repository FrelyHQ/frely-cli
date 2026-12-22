/**
 * What a new Skill version's capability manifest asks for that the accepted one did not. This mirrors the relay's
 * `skillManifestExpansion` (friday-relay `cloud-skill-manifest.ts`) so a device can decide on its own whether an
 * automatic update widens anything; the relay computes the same notices at publish time for the creator. One
 * addition for the device: a saved-data (config) field that disappears is a breaking config change, so it is
 * reported here too and also waits for confirmation.
 */
export type SkillCapabilityManifest = Record<string, unknown> | null;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap(item => {
    const id = record(item)?.id;
    return typeof id === "string" ? [id] : [];
  }) : [];
}
const added = (before: readonly string[], after: readonly string[]): string[] => after.filter(item => !before.includes(item));

interface ConfigField { name: string; sensitivity: string; required: boolean; suggestedScope: string }
function configFields(manifest: SkillCapabilityManifest): ConfigField[] {
  const fields = record(manifest?.config)?.fields;
  if (!Array.isArray(fields)) return [];
  return fields.flatMap(item => {
    const field = record(item);
    return field && typeof field.name === "string"
      ? [{ name: field.name, sensitivity: String(field.sensitivity ?? "public"), required: field.required === true, suggestedScope: String(field.suggestedScope ?? "project") }]
      : [];
  });
}

export function skillManifestExpansion(before: SkillCapabilityManifest, after: SkillCapabilityManifest): string[] {
  if (after === null) return [];
  const notices: string[] = [];
  const note = (label: string, items: readonly string[]) => { if (items.length) notices.push(`${label}: ${items.join(", ")}`); };
  const beforeRequires = record(before?.requires), afterRequires = record(after.requires);
  note("New required apps", added(ids(beforeRequires?.apps), ids(afterRequires?.apps)));
  note("New required CLIs", added(ids(beforeRequires?.clis), ids(afterRequires?.clis)));
  note("New required runtimes", added(ids(beforeRequires?.runtimes), ids(afterRequires?.runtimes)));
  note("New required accounts", added(ids(beforeRequires?.accounts), ids(afterRequires?.accounts)));
  const beforePermissions = record(before?.permissions), afterPermissions = record(after.permissions);
  if (record(afterPermissions?.unsandboxed)?.needed === true && record(beforePermissions?.unsandboxed)?.needed !== true) {
    notices.push("Now needs unsandboxed access");
  }
  note("New network domains", added(strings(record(beforePermissions?.network)?.domains), strings(record(afterPermissions?.network)?.domains)));
  if (record(afterPermissions?.network)?.telemetry === true && record(beforePermissions?.network)?.telemetry !== true) {
    notices.push("Now sends telemetry");
  }
  note("New browser domains", added(strings(record(beforePermissions?.browser)?.domains), strings(record(afterPermissions?.browser)?.domains)));
  note("New browser site categories", added(strings(record(beforePermissions?.browser)?.siteCategories), strings(record(afterPermissions?.browser)?.siteCategories)));
  note("New personal-data fields", added(strings(record(beforePermissions?.pii)?.fields), strings(record(afterPermissions?.pii)?.fields)));
  const beforeFields = new Map(configFields(before).map(field => [field.name, field]));
  const afterFields = configFields(after);
  note("New saved-data fields", afterFields.filter(field => !beforeFields.has(field.name)).map(field => field.name));
  note("Saved-data fields removed", [...beforeFields.keys()].filter(name => !afterFields.some(field => field.name === name)));
  const rank: Record<string, number> = { public: 0, private: 1, secret: 2 };
  const raised: string[] = [], nowRequired: string[] = [], nowGlobal: string[] = [];
  for (const field of afterFields) {
    const previous = beforeFields.get(field.name);
    if (!previous) continue;
    if ((rank[field.sensitivity] ?? 0) > (rank[previous.sensitivity] ?? 0)) raised.push(`${field.name} (${previous.sensitivity} → ${field.sensitivity})`);
    if (field.required && !previous.required) nowRequired.push(field.name);
    if (field.suggestedScope === "global" && previous.suggestedScope === "project") nowGlobal.push(field.name);
  }
  note("Saved-data fields with raised sensitivity", raised);
  note("Saved-data fields now required", nowRequired);
  note("Saved-data fields now suggested for global storage", nowGlobal);
  return notices;
}
