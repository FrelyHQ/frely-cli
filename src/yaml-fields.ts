/**
 * Flat `name: value` YAML mappings, the shape of a Skill's local config files (`data.local.yaml` for private
 * fields, `secrets.local.yaml` for secret ones). Only top-level scalar keys are read or written here; merging
 * keeps every other line of the file byte for byte, so a wizard or a secret drop never drops a key it does not
 * know about. Values are never returned by the key reader, so callers can ask "is this field set?" without the
 * value entering their context.
 */
const KEY_LINE = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t].*)?$/u;

/** Top-level keys whose value is set (non-empty, not null) in a flat mapping; values themselves are not read out. */
export function flatYamlSetKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const line of text.split("\n")) {
    const match = KEY_LINE.exec(line);
    if (!match) continue;
    const value = line.slice(match[1]!.length + 1).trim();
    if (value !== "" && value !== "null" && value !== "~" && value !== '""' && value !== "''") keys.add(match[1]!);
  }
  return keys;
}

/** Keys set under a top-level mapping section (`data:` in config.yaml), one indent level deep. */
export function yamlSectionSetKeys(text: string, section: string): Set<string> {
  const keys = new Set<string>();
  let inside = false;
  for (const line of text.split("\n")) {
    if (/^\S/u.test(line)) inside = line.trim() === `${section}:`;
    else if (inside) {
      const match = /^ {2}([A-Za-z_][A-Za-z0-9_-]*):[ \t]*(.*)$/u.exec(line);
      if (match && match[2]!.trim() !== "" && match[2]!.trim() !== "null" && match[2]!.trim() !== "~") keys.add(match[1]!);
    }
  }
  return keys;
}

const scalar = (value: string): string => JSON.stringify(value);

/**
 * Merge entries into a flat mapping: a key already present has its line (and any indented continuation lines
 * under it) replaced, a new key is appended, and every other line is kept as it was.
 */
export function mergeFlatYaml(text: string, entries: ReadonlyArray<readonly [string, string]>): string {
  const wanted = new Map(entries);
  const out: string[] = [];
  const lines = text === "" ? [] : text.replace(/\n$/u, "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = KEY_LINE.exec(lines[i]!);
    if (match && wanted.has(match[1]!)) {
      out.push(`${match[1]}: ${scalar(wanted.get(match[1]!)!)}`);
      wanted.delete(match[1]!);
      while (i + 1 < lines.length && /^[ \t]/u.test(lines[i + 1]!)) i++; // drop the old value's continuation
    } else out.push(lines[i]!);
  }
  for (const [name, value] of wanted) out.push(`${name}: ${scalar(value)}`);
  return `${out.join("\n")}\n`;
}

/** Merge entries into a top-level mapping section (`data:`), creating the section at the end when absent. */
export function mergeYamlSection(text: string, section: string, entries: ReadonlyArray<readonly [string, string]>): string {
  if (entries.length === 0) return text;
  const wanted = new Map(entries);
  const lines = text === "" ? [] : text.replace(/\n$/u, "").split("\n");
  const out: string[] = [];
  let inside = false, seenSection = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\S/u.test(line)) {
      if (inside) for (const [name, value] of wanted) { out.push(`  ${name}: ${scalar(value)}`); wanted.delete(name); }
      inside = line.trim() === `${section}:`;
      if (inside) seenSection = true;
      out.push(line);
      continue;
    }
    const match = inside ? /^ {2}([A-Za-z_][A-Za-z0-9_-]*):/u.exec(line) : null;
    if (match && wanted.has(match[1]!)) {
      out.push(`  ${match[1]}: ${scalar(wanted.get(match[1]!)!)}`);
      wanted.delete(match[1]!);
      while (i + 1 < lines.length && /^ {3,}/u.test(lines[i + 1]!)) i++;
    } else out.push(line);
  }
  if (!seenSection) out.push(`${section}:`);
  for (const [name, value] of wanted) out.push(`  ${name}: ${scalar(value)}`);
  return `${out.join("\n")}\n`;
}
