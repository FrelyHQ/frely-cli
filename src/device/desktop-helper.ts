import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Starts Frely Desktop Helper for one desktop takeover and speaks its socket protocol (native/desktop-helper/Sources/main.swift).
 *
 * The helper is its own signed app, so macOS grants Screen Recording and Accessibility to it alone. It is started with `open`, so
 * macOS attributes it to itself rather than to this process. It connects back to a socket in a fresh 0700 directory and must prove the
 * one-time token first. One helper serves one takeover and quits when it ends.
 */
export const DESKTOP_HELPER_APP_NAME = "Frely Desktop Helper.app";
const MAX_JSON_BYTES = 64 * 1024;
const MAX_VIDEO_BYTES = 1024 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;

/** The real bundle Frely runs: ~/Applications, where the owner can see, grant permissions to, and delete it. */
export function desktopHelperPath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (env.FRELY_DESKTOP_HELPER_APP) return env.FRELY_DESKTOP_HELPER_APP;
  return join(home, "Applications", DESKTOP_HELPER_APP_NAME);
}
/** The checksum-verified, locally signed cache copy the ~/Applications bundle is published from (rollback source). */
export function desktopHelperCachePath(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "frely", "desktop-helper", DESKTOP_HELPER_APP_NAME);
}

/** Desktop takeover stays off until the helper is installed on this Mac. */
export function desktopHelperAvailable(env: NodeJS.ProcessEnv = process.env, platform = process.platform): boolean {
  return platform === "darwin" && existsSync(join(desktopHelperPath(env), "Contents", "MacOS", "frely-desktop-helper"));
}

export interface DesktopDisplay { id: number; width: number; height: number; main: boolean }
export interface DesktopReady { screenCapture: boolean; accessibility: boolean; displays: DesktopDisplay[] }
export interface DesktopStarted { width: number; height: number; codec: string }
export interface DesktopHelperEvents {
  onStarted?(info: DesktopStarted): void;
  onResized?(size: { width: number; height: number }): void;
  onFrame?(frame: Buffer): void;
  onWarning?(code: string): void;
  onError?(code: string): void;
  onEnd?(reason: string): void;
}

export interface DesktopHelperDeps {
  appPath?: string;
  launch?: (appPath: string, env: Record<string, string>) => ChildProcess;
}

const defaultLaunch = (appPath: string, env: Record<string, string>): ChildProcess =>
  spawn("open", ["-n", "-g", ...Object.entries(env).flatMap(([key, value]) => ["--env", `${key}=${value}`]), appPath], { stdio: "ignore" });

export class DesktopHelper {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private readyWaiter: { resolve: (ready: DesktopReady) => void; reject: (error: Error) => void } | undefined;

  private constructor(private readonly socket: Socket, private readonly cleanup: () => Promise<void>, private events: DesktopHelperEvents) {}

  /**
   * Starts the helper and resolves once it has proved the token and described this Mac.
   * `signal` bounds the start only: once this resolves, aborting it no longer touches the helper.
   */
  static async open(events: DesktopHelperEvents, deps: DesktopHelperDeps = {}, signal?: AbortSignal): Promise<{ helper: DesktopHelper; ready: DesktopReady }> {
    const dir = await mkdtemp(join(tmpdir(), "frely-desktop-"));
    await chmod(dir, 0o700);
    const path = join(dir, "s");
    const token = randomBytes(32).toString("hex");
    let server: Server | undefined;
    let child: ChildProcess | undefined;
    const cleanup = async () => {
      server?.close();
      await rm(dir, { recursive: true, force: true });
    };
    let onAbort: (() => void) | undefined;
    try {
      const socket = await new Promise<Socket>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Frely Desktop Helper did not start.")), CONNECT_TIMEOUT_MS);
        const fail = (error: Error) => { clearTimeout(timer); reject(error); };
        if (signal?.aborted) { fail(new Error("cancelled")); return; }
        onAbort = () => fail(new Error("cancelled"));
        signal?.addEventListener("abort", onAbort, { once: true });
        server = createServer((connection) => {
          // One connection only: the first is the helper; the listener closes right away.
          server?.close();
          clearTimeout(timer);
          resolve(connection);
        });
        server.maxConnections = 1;
        server.once("error", fail);
        server.listen(path, () => {
          void chmod(path, 0o600).catch(() => undefined);
          child = (deps.launch ?? defaultLaunch)(deps.appPath ?? desktopHelperPath(), { FRELY_DESKTOP_SOCKET: path, FRELY_DESKTOP_TOKEN: token });
          child.once("error", fail);
          child.once("exit", (code) => { if (code) fail(new Error("Frely Desktop Helper could not be opened.")); });
        });
      });
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      const helper = new DesktopHelper(socket, cleanup, events);
      const ready = await helper.handshake(token, signal);
      return { helper, ready };
    } catch (error) {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      await cleanup();
      throw error;
    }
  }

  private handshake(token: string, signal?: AbortSignal): Promise<DesktopReady> {
    return new Promise<DesktopReady>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error("Frely Desktop Helper did not answer.")); this.close("no_answer"); }, CONNECT_TIMEOUT_MS);
      // The abort only cancels the handshake; a running takeover ends by its own stop, expiry or lost connection.
      const onAbort = () => { this.readyWaiter?.reject(new Error("cancelled")); this.close("cancelled"); };
      const settle = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      this.readyWaiter = {
        resolve: (ready) => { settle(); resolve(ready); },
        reject: (error) => { settle(); reject(error); },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.socket.on("data", (chunk) => this.read(chunk));
      this.socket.on("close", () => this.finish("socket_closed"));
      this.socket.on("error", () => this.finish("socket_closed"));
      this.send({ type: "hello", token });
    });
  }

  private read(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 5) {
      const length = this.buffer.readUInt32BE(0);
      const kind = this.buffer[4];
      if (length < 1 || (kind === 1 && length > MAX_JSON_BYTES + 1) || (kind === 2 && length > MAX_VIDEO_BYTES + 1) || (kind !== 1 && kind !== 2)) { this.close("bad_message"); return; }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(5, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      if (kind === 2) { this.events.onFrame?.(Buffer.from(body)); continue; }
      let message: Record<string, unknown>;
      try { message = JSON.parse(body.toString("utf8")) as Record<string, unknown>; } catch { this.close("bad_message"); return; }
      this.message(message);
    }
  }

  private message(message: Record<string, unknown>): void {
    switch (message.type) {
      case "hello": return;
      case "ready": {
        const displays = Array.isArray(message.displays) ? message.displays.filter(isDisplay) : [];
        this.readyWaiter?.resolve({ screenCapture: message.screenCapture === true, accessibility: message.accessibility === true, displays });
        this.readyWaiter = undefined;
        return;
      }
      case "started":
        if (typeof message.width === "number" && typeof message.height === "number") this.events.onStarted?.({ width: message.width, height: message.height, codec: typeof message.codec === "string" ? message.codec : "avc1.42E01F" });
        return;
      case "resized":
        if (typeof message.width === "number" && typeof message.height === "number") this.events.onResized?.({ width: message.width, height: message.height });
        return;
      case "warning": if (typeof message.code === "string") this.events.onWarning?.(message.code); return;
      case "error": if (typeof message.code === "string") this.events.onError?.(message.code); return;
      case "ended": this.finish(typeof message.reason === "string" ? message.reason : "ended"); return;
      default: return;
    }
  }

  private send(message: Record<string, unknown>): void {
    if (this.ended || this.socket.destroyed) return;
    const body = Buffer.from(JSON.stringify(message));
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length + 1);
    head[4] = 1;
    this.socket.write(Buffer.concat([head, body]));
  }

  setEvents(events: DesktopHelperEvents): void { this.events = events; }

  start(display: "test" | number, settings: { maxWidth?: number; fps?: number; bitrate?: number }): void {
    this.send({ type: "start", display, ...settings });
  }
  settings(settings: { maxWidth?: number; fps?: number; bitrate?: number }): void { this.send({ type: "settings", ...settings }); }
  keyFrame(): void { this.send({ type: "keyframe" }); }
  input(input: Record<string, unknown>): void { this.send({ type: "input", input }); }

  /** Asks the helper to stop; it quits on its own once the socket closes, too. */
  close(reason = "stopped_by_owner"): void {
    if (this.ended) return;
    this.send({ type: "stop" });
    setTimeout(() => this.socket.destroy(), 500).unref();
    this.finish(reason);
  }

  private finish(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.readyWaiter?.reject(new Error(`Frely Desktop Helper ended: ${reason}`));
    this.readyWaiter = undefined;
    void this.cleanup();
    this.events.onEnd?.(reason);
  }
}

function isDisplay(value: unknown): value is DesktopDisplay {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Number.isSafeInteger(record.id) && Number.isSafeInteger(record.width) && Number.isSafeInteger(record.height) && typeof record.main === "boolean";
}
