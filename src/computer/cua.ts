import { execFile as execFileCallback } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DriverStatus } from "./driver-router.js";
import type { OcuBackend, OcuResult, OcuTool } from "./ocu.js";

const execFile = promisify(execFileCallback);
const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

export const CUA_MAC_BUNDLE_ID = "com.trycua.driver";
export const CUA_MAC_TEAM_ID = "YCK386LBJ7";
export const CUA_APP_PATH = "/Applications/CuaDriver.app";

/** Runs a cua-driver helper command; returns stdout+stderr. Injectable for tests. */
export type CuaRun = (command: string, args: string[]) => Promise<string>;

async function defaultRun(command: string, args: string[]): Promise<string> {
  const { stdout, stderr } = await execFile(command, args, { timeout: 60_000, maxBuffer: 32 * 1024 * 1024 })
    .catch((error: { stdout?: string; stderr?: string; message?: string }) => ({
      stdout: error.stdout ?? "", stderr: error.stderr ?? error.message ?? "",
    }));
  return `${stdout}\n${stderr}`;
}

export interface CuaDiscoveryDeps {
  platform?: NodeJS.Platform;
  home?: string;
  pathEnv?: string;
  run?: CuaRun;
  /** Owner-approved enablement, from the local-MCP registry. */
  enabled?: boolean;
}

/** Candidate cua-driver binaries, most specific first. Detection only. */
export function cuaCandidatePaths(deps: CuaDiscoveryDeps = {}): string[] {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const paths: string[] = [];
  if (platform === "darwin") paths.push(join(CUA_APP_PATH, "Contents", "MacOS", "cua-driver"));
  paths.push(join(home, ".local", "bin", platform === "win32" ? "cua-driver.exe" : "cua-driver"));
  const sep = platform === "win32" ? ";" : ":";
  for (const dir of (deps.pathEnv ?? process.env.PATH ?? "").split(sep)) {
    if (dir) paths.push(join(dir, platform === "win32" ? "cua-driver.exe" : "cua-driver"));
  }
  return [...new Set(paths)];
}

export function parseCuaVersion(raw: string): string | undefined {
  return /(\d+\.\d+\.\d+)/u.exec(raw)?.[1];
}

export function parseCuaPermissions(raw: string): { accessibility?: boolean; screenRecording?: boolean; daemonRunning?: boolean } {
  try {
    const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown>;
    return {
      ...(typeof parsed.accessibility === "boolean" ? { accessibility: parsed.accessibility } : {}),
      ...(typeof parsed.screen_recording === "boolean" ? { screenRecording: parsed.screen_recording } : {}),
      ...(typeof parsed.daemon_running === "boolean" ? { daemonRunning: parsed.daemon_running } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Discovers a user-installed Cua Driver: binary, version, daemon and TCC
 * state, reported as router input. Nothing is trusted for desktop control
 * until the owner enables it; on macOS the app bundle identity is checked
 * when the binary lives in CuaDriver.app.
 */
export async function discoverCua(deps: CuaDiscoveryDeps = {}): Promise<DriverStatus> {
  const run = deps.run ?? defaultRun;
  const enabled = deps.enabled ?? false;
  let binary: string | undefined;
  for (const candidate of cuaCandidatePaths(deps)) {
    if (await exists(candidate)) { binary = candidate; break; }
  }
  if (!binary) return { driver: "cua", installed: false, enabled, permissions: {} };
  const version = parseCuaVersion(await run(binary, ["--version"]).catch(() => ""));
  const permissions = parseCuaPermissions(await run(binary, ["permissions", "status", "--json"]).catch(() => ""));
  return {
    driver: "cua",
    installed: true,
    ...(version ? { version } : {}),
    enabled,
    ...(permissions.daemonRunning !== undefined ? { daemonRunning: permissions.daemonRunning } : {}),
    permissions: {
      ...(permissions.accessibility !== undefined ? { accessibility: permissions.accessibility } : {}),
      ...(permissions.screenRecording !== undefined ? { screenRecording: permissions.screenRecording } : {}),
    },
    binary,
  };
}

interface CuaWindow { window_id: number; pid: number; app_name?: string; title?: string; is_on_screen?: boolean }
interface AppTarget { pid: number; windowId: number; snapshotId?: string }

/**
 * Unified-contract backend over an externally installed cua-driver, via its
 * daemon `call` surface. Element indexes in the unified contract map to
 * Cua element tokens `<snapshot_id>:<row>` from the latest get_app_state
 * for that app; a fresh snapshot replaces them, exactly like upstream.
 * One session label binds snapshots and actions together.
 */
export class CuaBackend implements OcuBackend {
  private readonly binary: string;
  private readonly run: CuaRun;
  private readonly session: string;
  private readonly targets = new Map<string, AppTarget>();

  constructor(binary: string, options: { run?: CuaRun; session?: string } = {}) {
    this.binary = binary;
    this.run = options.run ?? defaultRun;
    this.session = options.session ?? "frely-computer";
  }

  async listTools(): Promise<OcuTool[]> {
    // The unified contract is Frely's reviewed subset (contract.ts); the
    // toolset intersects this list with it, so advertise the full subset.
    return [
      "list_apps", "list_windows", "get_app_state", "click", "perform_secondary_action",
      "scroll", "drag", "type_text", "press_key", "set_value",
    ].map((name) => ({ name, inputSchema: { type: "object" } }));
  }

  private async call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const raw = await this.run(this.binary, ["call", name, JSON.stringify({ ...args, session: this.session })]);
    const start = raw.indexOf("{");
    if (start < 0) throw new Error(`cua-driver ${name} returned no JSON: ${raw.trim().slice(0, 300)}`);
    const parsed = JSON.parse(raw.slice(start)) as Record<string, unknown>;
    const error = parsed.error as { code?: string; message?: string } | undefined;
    if (error) throw new Error(`cua-driver ${name} failed (${error.code ?? "error"}): ${error.message ?? raw.trim().slice(0, 300)}`);
    return parsed;
  }

  private async target(app: string, windowId?: number): Promise<AppTarget> {
    const cached = this.targets.get(app.toLowerCase());
    if (cached && (windowId === undefined || cached.windowId === windowId)) return cached;
    const listed = await this.call("list_windows", { app });
    const windows = (listed.windows as CuaWindow[] | undefined) ?? [];
    const chosen = windows.find((w) => w.window_id === windowId)
      ?? windows.find((w) => w.is_on_screen)
      ?? windows[0];
    if (!chosen) throw new Error(`No window found for app ${JSON.stringify(app)}; launch it first or check the name.`);
    const target: AppTarget = { pid: chosen.pid, windowId: chosen.window_id };
    this.targets.set(app.toLowerCase(), target);
    return target;
  }

  private token(app: string, elementIndex: unknown): string {
    const snapshotId = this.targets.get(app.toLowerCase())?.snapshotId;
    if (!snapshotId) throw new Error("No snapshot for this app yet; call get_app_state first so element indexes resolve to Cua element tokens.");
    return `${snapshotId}:${String(elementIndex)}`;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<OcuResult> {
    const app = typeof args.app === "string" ? args.app : "";
    const text = (value: unknown): OcuResult => ({
      content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
    });
    switch (name) {
      case "list_apps": {
        // One app per line, like OCU: the toolset redacts blocked-app
        // lines, and a single-line JSON blob mentioning one blocked app
        // would be redacted whole (observed live: empty list_apps).
        const listed = await this.call("list_apps", {});
        const apps = Array.isArray(listed.apps) ? listed.apps as Record<string, unknown>[] : [];
        if (!apps.length) return text(listed);
        return text(apps.map((a) => {
          const name = typeof a.name === "string" ? a.name : "unknown";
          const bundle = typeof a.bundle_id === "string" ? ` (${a.bundle_id})` : "";
          const pid = typeof a.pid === "number" && a.pid > 0 ? ` pid=${a.pid}` : "";
          const running = a.running === true ? " running" : "";
          return `${name}${bundle}${pid}${running}`;
        }).join("\n"));
      }
      case "list_windows": {
        const listed = await this.call("list_windows", { app });
        return text(listed.windows ?? listed);
      }
      case "get_app_state": {
        const target = await this.target(app, typeof args.window_id === "number" ? args.window_id : undefined);
        const state = await this.call("get_window_state", {
          pid: target.pid,
          window_id: target.windowId,
          ...(typeof args.max_tree_depth === "number" ? { max_depth: args.max_tree_depth } : {}),
          ...(typeof args.max_tree_nodes === "number" ? { max_elements: args.max_tree_nodes } : {}),
        });
        if (typeof state.snapshot_id === "string") target.snapshotId = state.snapshot_id;
        const content: OcuResult["content"] = [
          { type: "text", text: String(state.tree_markdown ?? JSON.stringify(state)) },
        ];
        if (typeof state.screenshot_png_b64 === "string") {
          content.push({ type: "image", data: state.screenshot_png_b64, mimeType: "image/png" });
        }
        return { content };
      }
      case "click": {
        const target = await this.target(app);
        const clickArgs: Record<string, unknown> = { pid: target.pid, window_id: target.windowId };
        if (args.element_index !== undefined) clickArgs.element_token = this.token(app, args.element_index);
        if (typeof args.x === "number") clickArgs.x = args.x;
        if (typeof args.y === "number") clickArgs.y = args.y;
        if (typeof args.mouse_button === "string") clickArgs.button = args.mouse_button;
        if (typeof args.click_count === "number" && args.click_count > 1) clickArgs.click_count = args.click_count;
        return text(await this.call("click", clickArgs));
      }
      case "perform_secondary_action": {
        const target = await this.target(app);
        return text(await this.call("click", {
          pid: target.pid, window_id: target.windowId,
          element_token: this.token(app, args.element_index),
          action: String(args.action ?? "press"),
        }));
      }
      case "scroll": {
        const target = await this.target(app);
        return text(await this.call("scroll", {
          pid: target.pid, window_id: target.windowId,
          element_token: this.token(app, args.element_index),
          direction: String(args.direction ?? "down"),
          ...(typeof args.pages === "number" ? { amount: Math.max(1, Math.round(args.pages * 5)) } : {}),
        }));
      }
      case "drag": {
        const target = await this.target(app);
        return text(await this.call("drag", {
          pid: target.pid, window_id: target.windowId,
          from_x: args.from_x, from_y: args.from_y, to_x: args.to_x, to_y: args.to_y,
        }));
      }
      case "type_text": {
        const target = await this.target(app);
        return text(await this.call("type_text", {
          pid: target.pid, window_id: target.windowId, text: String(args.text ?? ""),
        }));
      }
      case "press_key": {
        const target = await this.target(app);
        const key = String(args.key ?? "");
        const parts = key.split("+").map((part) => part.trim()).filter(Boolean);
        const modifiers = parts.slice(0, -1).map((part) => part.replace(/^cmd$/iu, "command"));
        return text(await this.call("press_key", {
          pid: target.pid, window_id: target.windowId,
          key: parts.at(-1) ?? key,
          ...(modifiers.length ? { modifiers } : {}),
        }));
      }
      case "set_value": {
        const target = await this.target(app);
        return text(await this.call("set_value", {
          pid: target.pid, window_id: target.windowId,
          element_token: this.token(app, args.element_index),
          value: String(args.value ?? ""),
        }));
      }
      default:
        return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
    }
  }

  async close(): Promise<void> {
    this.targets.clear();
  }
}
