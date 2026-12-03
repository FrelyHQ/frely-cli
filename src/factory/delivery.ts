import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";

/** What one round produced (D25): files in out/, and an optional out/result.json. */
export type RoundState = "completed" | "input-required" | "failed";

export interface RoundFile { readonly path: string; readonly bytes: number }
export interface Delivery {
  readonly state: RoundState;
  readonly summary: string;
  readonly question?: string;
  readonly files: RoundFile[];
  /** Files left out and why (link, over the size limit, empty). */
  readonly rejected: Array<{ path: string; reason: string }>;
}

interface ResultJson { status?: unknown; summary?: unknown; question?: unknown }

async function walk(dir: string, base: string, out: RoundFile[]): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) { out.push({ path: `${relative(base, full)}\0link`, bytes: -1 }); continue; }
    if (entry.isDirectory()) await walk(full, base, out);
    else out.push({ path: relative(base, full), bytes: (await stat(full)).size });
  }
}

/**
 * Reads the round's result. `result.json` says `needs_input` (asks the buyer a question) or `done`; with no `result.json`, files in out/ mean
 * completed and an empty out/ falls back to the agent's last reply. A broken `result.json` is ignored, not fatal.
 */
export async function readDelivery(copyDir: string, lastReply: string, options: { maxFileBytes: number; agentFailed?: boolean }): Promise<Delivery> {
  const outDir = join(copyDir, "out");
  const all: RoundFile[] = [];
  await walk(outDir, outDir, all);
  const rejected: Delivery["rejected"] = [];
  const files: RoundFile[] = [];
  let parsed: ResultJson = {};
  const raw = await readFile(join(outDir, "result.json"), "utf8").catch(() => undefined);
  if (raw !== undefined) { try { const value = JSON.parse(raw) as unknown; if (value !== null && typeof value === "object") parsed = value as ResultJson; } catch { /* ignored */ } }
  for (const file of all) {
    if (file.path.endsWith("\0link")) { rejected.push({ path: file.path.slice(0, -5), reason: "symbolic link" }); continue; }
    if (file.path === "result.json") continue;
    if (file.bytes === 0) { rejected.push({ path: file.path, reason: "empty file" }); continue; }
    if (file.bytes > options.maxFileBytes) { rejected.push({ path: file.path, reason: "over the size limit" }); continue; }
    files.push(file);
  }
  const summary = typeof parsed.summary === "string" && parsed.summary.trim() !== "" ? parsed.summary.trim() : lastReply.trim();
  if (options.agentFailed === true) return { state: "failed", summary, files: [], rejected };
  if (parsed.status === "needs_input") return { state: "input-required", summary, question: typeof parsed.question === "string" && parsed.question.trim() !== "" ? parsed.question.trim() : summary, files: [], rejected };
  if (files.length === 0 && summary === "") return { state: "failed", summary: "The agent finished without producing anything.", files, rejected };
  return { state: "completed", summary, files, rejected };
}
