import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { ensureWorkRoot } from "../runtime/work-root.js";

export async function folderSize(path: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
    const full = join(path, entry.name);
    if (entry.isSymbolicLink()) continue;
    total += entry.isDirectory() ? await folderSize(full) : (await stat(full).catch(() => ({ size: 0 }))).size;
  }
  return total;
}

export const ensureWorkRootFor = (): Promise<string> => ensureWorkRoot();
