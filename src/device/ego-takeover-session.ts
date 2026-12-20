import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES, isTakeoverJpeg } from "./protocol.js";

/**
 * Browser takeover on the device: one fixed ego lite script per session drives one tab of one task space.
 * The script talks to this process only over a Unix socket in a private 0700 directory; it inherits no environment of ours.
 * Only spaces the user owns, or that an agent handed to the user, can be taken over, and control goes back the way it came.
 */
const EGO = "ego-browser";
export const TAKEOVER_MAX_WIDTH = 720;
export const TAKEOVER_FRAME_MS = 250;
export const TAKEOVER_QUALITY = 35;
/** What the viewer may pick for the picture: its largest width in pixels, the JPEG quality and frames per second. */
export const TAKEOVER_SETTINGS_LIMITS = { width: [240, 1280], quality: [10, 80], fps: [1, 10] } as const;
/** A phone-sized viewport the viewer may ask the tab to show, in CSS pixels. */
export const TAKEOVER_PHONE_LIMITS = { width: [240, 1024], height: [320, 2048] } as const;
/** Zoom level in percent of the whole viewport shown; 100 is unzoomed. */
export const TAKEOVER_ZOOM_LIMITS = [100, 400] as const;
/** An unchanged picture is repeated this often so the viewer knows it is current; the viewer stops sending taps on a picture older than 12 s. */
export const TAKEOVER_KEEPALIVE_MS = 10_000;
const LINE_LIMIT = Math.ceil(DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES / 3) * 4 + 256;

export const TAKEOVER_KEYS = ["Enter", "Backspace", "Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"] as const;
export type TakeoverKey = (typeof TAKEOVER_KEYS)[number];
export type TakeoverInput =
  | { type: "click"; x: number; y: number }
  | { type: "scroll"; dx: number; dy: number }
  | { type: "text"; text: string }
  | { type: "key"; key: TakeoverKey }
  | { type: "settings"; width: number; quality: number; fps: number }
  | { type: "viewport"; mode: "phone"; width: number; height: number }
  | { type: "viewport"; mode: "desktop" }
  /** Magnify around a tap point in frame pixels; level 100 is the whole viewport, 400 a quarter of it. Only that region is captured and sent. */
  | { type: "zoom"; level: number; x: number; y: number };

export interface TakeoverSpace { id: number; name: string; ownership: string; controllable: boolean; title?: string }
export const CONTROLLABLE_OWNERSHIP = ["user", "agentDelegatedToUser"] as const;

const int = (value: unknown, limit: number, min = -limit): value is number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= limit;
const within = (value: unknown, [min, max]: readonly [number, number]): value is number => int(value, max, min);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The only inputs the script will act on; anything else is dropped before it reaches the browser. */
export function parseTakeoverInput(value: unknown): TakeoverInput | undefined {
  if (!value || typeof value !== "object") return;
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input).sort().join(",");
  if (input.type === "click" && keys === "type,x,y" && int(input.x, 8192, 0) && int(input.y, 8192, 0)) return { type: "click", x: input.x, y: input.y };
  if (input.type === "scroll" && keys === "dx,dy,type" && int(input.dx, 4096) && int(input.dy, 4096)) return { type: "scroll", dx: input.dx, dy: input.dy };
  if (input.type === "text" && keys === "text,type" && typeof input.text === "string" && input.text.length >= 1 && input.text.length <= 1024 && !CONTROL.test(input.text)) {
    return input.text === "\n" || input.text === "\r" || input.text === "\r\n" ? { type: "key", key: "Enter" } : { type: "text", text: input.text };
  }
  if (input.type === "key" && keys === "key,type" && (TAKEOVER_KEYS as readonly unknown[]).includes(input.key)) return { type: "key", key: input.key as TakeoverKey };
  if (input.type === "settings" && keys === "fps,quality,type,width" && within(input.width, TAKEOVER_SETTINGS_LIMITS.width) &&
      within(input.quality, TAKEOVER_SETTINGS_LIMITS.quality) && within(input.fps, TAKEOVER_SETTINGS_LIMITS.fps)) {
    return { type: "settings", width: input.width, quality: input.quality, fps: input.fps };
  }
  if (input.type === "viewport" && input.mode === "phone" && keys === "height,mode,type,width" && within(input.width, TAKEOVER_PHONE_LIMITS.width) &&
      within(input.height, TAKEOVER_PHONE_LIMITS.height)) {
    return { type: "viewport", mode: "phone", width: input.width, height: input.height };
  }
  if (input.type === "viewport" && input.mode === "desktop" && keys === "mode,type") return { type: "viewport", mode: "desktop" };
  if (input.type === "zoom" && keys === "level,type,x,y" && within(input.level, TAKEOVER_ZOOM_LIMITS) && int(input.x, 8192, 0) && int(input.y, 8192, 0)) {
    return { type: "zoom", level: input.level, x: input.x, y: input.y };
  }
}

export function takeoverAvailable(platform = process.platform, path = process.env.PATH ?? ""): boolean {
  if (platform !== "darwin") return false;
  return path.split(":").some((dir) => dir && spawnable(join(dir, EGO)));
}
function spawnable(file: string): boolean {
  try { return statSync(file).isFile(); } catch { return false; }
}

/** Lists the spaces as one JSON line; names and the first recent tab title only. */
export function buildSpacesScript(): string {
  return `const CONTROLLABLE = ${JSON.stringify(CONTROLLABLE_OWNERSHIP)};
const spaces = await listTaskSpaces();
console.log(JSON.stringify(spaces.map((space) => ({
  id: space.id,
  name: typeof space.name === "string" ? space.name.slice(0, 120) : "",
  ownership: String(space.ownership),
  controllable: CONTROLLABLE.includes(space.ownership),
  ...(Array.isArray(space.recentTabTitles) && typeof space.recentTabTitles[0] === "string" ? { title: space.recentTabTitles[0].slice(0, 120) } : {}),
}))));
`;
}

/**
 * The session script. Only the socket path, the space id and fixed numbers are embedded, each as JSON; nothing from the relay or a page is
 * ever spliced into code. Inputs arrive as JSON lines and are re-checked here; frames leave as JSON lines with base64 JPEG.
 */
export function buildSessionScript(input: { socketPath: string; spaceId: number; maxWidth?: number; frameMs?: number; quality?: number }): string {
  return `const net = await import("node:net");
const SOCKET = ${JSON.stringify(input.socketPath)};
const SPACE = ${JSON.stringify(input.spaceId)};
// The viewer can change these three with a settings input; the values here are the defaults.
let MAX_WIDTH = ${JSON.stringify(input.maxWidth ?? TAKEOVER_MAX_WIDTH)};
let FRAME_MS = ${JSON.stringify(input.frameMs ?? TAKEOVER_FRAME_MS)};
let QUALITY = ${JSON.stringify(input.quality ?? TAKEOVER_QUALITY)};
const KEEPALIVE_MS = ${JSON.stringify(TAKEOVER_KEEPALIVE_MS)};
const SETTINGS = ${JSON.stringify(TAKEOVER_SETTINGS_LIMITS)};
const PHONE = ${JSON.stringify(TAKEOVER_PHONE_LIMITS)};
const ZOOM = ${JSON.stringify(TAKEOVER_ZOOM_LIMITS)};
const within = (value, [min, max]) => Number.isInteger(value) && value >= min && value <= max;
const KEYS = {
  Enter: { code: "Enter", vk: 13, text: "\\r" }, Backspace: { code: "Backspace", vk: 8 }, Tab: { code: "Tab", vk: 9 }, Escape: { code: "Escape", vk: 27 },
  ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowDown: { code: "ArrowDown", vk: 40 }, ArrowLeft: { code: "ArrowLeft", vk: 37 }, ArrowRight: { code: "ArrowRight", vk: 39 },
};
// The loop pauses here between frames; a new input or a stop wakes it at once.
let wake = null;
const sleep = (ms) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); if (wake === done) wake = null; resolve(); };
  const timer = setTimeout(done, ms);
  wake = done;
});
const wakeUp = () => { if (wake) wake(); };
const socket = net.connect(SOCKET);
await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
const send = (message) => { if (!socket.destroyed) socket.write(JSON.stringify(message) + "\\n"); };
let stopped = false;
let endReason = "stopped";
const stop = (reason) => { if (!stopped) { stopped = true; endReason = reason; } wakeUp(); };
const queue = [];
let buffer = "";
socket.setEncoding("utf8");
socket.on("data", (chunk) => {
  buffer += chunk;
  if (buffer.length > 65536) return stop("bad_message");
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let message;
    try { message = JSON.parse(line); } catch { return stop("bad_message"); }
    if (message && message.t === "stop") return stop("stopped");
    if (message && message.t === "input" && queue.length < 64) { queue.push(message.input); wakeUp(); }
  }
});
socket.on("close", () => stop("stopped"));
socket.on("error", () => stop("stopped"));

const spaces = await listTaskSpaces();
const space = spaces.find((item) => item.id === SPACE);
const ownership = space ? space.ownership : "missing";
if (ownership !== "user" && ownership !== "agentDelegatedToUser") {
  send({ t: "end", reason: ownership === "missing" ? "space_missing" : "space_busy" });
  socket.end();
} else {
  const task = ownership === "user" ? await claimTaskSpace(SPACE) : await takeOverTaskSpace(SPACE);
  let page, emulated = false;
  try {
    page = (await task.pages())[0];
    if (!page) {
      const tabs = await task.tabs();
      const active = tabs.find((tab) => tab.active) ?? tabs[0];
      if (!active) throw Object.assign(new Error("no tab"), { reason: "no_tab" });
      page = active.label ? task.page(active.label) : await task.adopt(active.page);
    }
    let size;
    const measure = async () => {
      const metrics = await page.cdp("Page.getLayoutMetrics", {});
      const viewport = metrics.cssVisualViewport ?? metrics.visualViewport;
      // A phone view of a page not made for phones is zoomed out (scale below 1): the clip is in CSS pixels, while the
      // picture is in screen pixels, so a 390-wide phone gives a 390-wide picture however wide the page lays out.
      // CDP mouse input is in CSS pixels too, so a tap in picture pixels maps by clip/frame, not by screen/frame:
      // with the screen ratio a phone-view tap lands scaled toward the top-left and misses every button.
      const scale = Number(viewport.scale) > 0 ? Number(viewport.scale) : 1;
      const clipWidth = viewport.clientWidth, clipHeight = viewport.clientHeight;
      const width = Math.round(clipWidth * scale), height = Math.round(clipHeight * scale);
      const dpr = Number(await page.evaluate(() => window.devicePixelRatio)) || 1;
      const frameWidth = Math.min(MAX_WIDTH, width);
      const frameHeight = Math.round(height * frameWidth / width);
      return { width, height, clipWidth, clipHeight, dpr, scale, frameWidth, frameHeight };
    };
    size = await measure();
    send({ t: "ready", w: size.frameWidth, h: size.frameHeight });
    // Zoom shows only part of the viewport, captured at the picture width so the region arrives magnified, not upscaled from a small frame.
    // Taps map through the region of the last frame actually sent and that frame's real JPEG size: the capture scale's
    // interaction with devicePixelRatio differs across Chrome builds, so assuming the announced size can halve every tap.
    let zoomLevel = 100, zoomCenter = null, scaleFix = 1;
    let lastRegion = { x: 0, y: 0, width: size.clipWidth, height: size.clipHeight };
    let lastPage = { x: 0, y: 0 };
    let framePx = { w: size.frameWidth, h: size.frameHeight };
    const jpegSize = (data) => {
      try {
        const bin = atob(data.slice(0, 65536));
        for (let i = 2; i + 9 < bin.length; i++) {
          if (bin.charCodeAt(i) === 0xff && (bin.charCodeAt(i + 1) === 0xc0 || bin.charCodeAt(i + 1) === 0xc2)) {
            return { h: (bin.charCodeAt(i + 5) << 8) | bin.charCodeAt(i + 6), w: (bin.charCodeAt(i + 7) << 8) | bin.charCodeAt(i + 8) };
          }
        }
      } catch {}
      return null;
    };
    const mapTap = (x, y) => ({
      x: Math.round((lastRegion.x - lastPage.x) + x * lastRegion.width / framePx.w),
      y: Math.round((lastRegion.y - lastPage.y) + y * lastRegion.height / framePx.h),
    });
    const clampCenter = () => {
      if (!zoomCenter) return;
      const w = size.clipWidth * 100 / zoomLevel, h = size.clipHeight * 100 / zoomLevel;
      zoomCenter = {
        x: Math.max(w / 2, Math.min(size.clipWidth - w / 2, zoomCenter.x)),
        y: Math.max(h / 2, Math.min(size.clipHeight - h / 2, zoomCenter.y)),
      };
    };
    let tick = 0, lastInput = Date.now(), lastFrame = "", lastSent = 0;
    while (!stopped) {
      let handled = false, reframe = false;
      while (queue.length && !stopped) {
        const input = queue.shift();
        lastInput = Date.now();
        handled = true;
        if (input?.type === "click" && Number.isInteger(input.x) && Number.isInteger(input.y)) {
          const at = mapTap(input.x, input.y);
          if (at.x >= 0 && at.y >= 0 && at.x <= size.clipWidth && at.y <= size.clipHeight) {
            await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
            await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });
            await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1 });
          }
        } else if (input?.type === "zoom" && within(input.level, ZOOM) && Number.isInteger(input.x) && Number.isInteger(input.y)) {
          zoomCenter = mapTap(input.x, input.y);
          zoomLevel = input.level;
          if (zoomLevel <= 100) { zoomLevel = 100; zoomCenter = null; }
          clampCenter();
          reframe = true;
        } else if (input?.type === "scroll" && Number.isInteger(input.dx) && Number.isInteger(input.dy) && zoomLevel > 100 && zoomCenter) {
          // Dragging while zoomed pans the magnified region instead of scrolling the page.
          zoomCenter = {
            x: zoomCenter.x + input.dx * lastRegion.width / framePx.w,
            y: zoomCenter.y + input.dy * lastRegion.height / framePx.h,
          };
          clampCenter();
          reframe = true;
        } else if (input?.type === "scroll" && Number.isInteger(input.dx) && Number.isInteger(input.dy)) {
          await page.cdp("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(size.clipWidth / 2), y: Math.round(size.clipHeight / 2), deltaX: Math.round(input.dx * size.clipWidth / framePx.w), deltaY: Math.round(input.dy * size.clipHeight / framePx.h) });
        } else if (input?.type === "text" && typeof input.text === "string" && input.text.length <= 1024) {
          await page.cdp("Input.insertText", { text: input.text });
        } else if (input?.type === "key" && Object.hasOwn(KEYS, input.key)) {
          const key = KEYS[input.key];
          await page.cdp("Input.dispatchKeyEvent", { type: key.text ? "keyDown" : "rawKeyDown", key: input.key, code: key.code, windowsVirtualKeyCode: key.vk, ...(key.text ? { text: key.text } : {}) });
          await page.cdp("Input.dispatchKeyEvent", { type: "keyUp", key: input.key, code: key.code, windowsVirtualKeyCode: key.vk });
        } else if (input?.type === "settings" && within(input.width, SETTINGS.width) && within(input.quality, SETTINGS.quality) && within(input.fps, SETTINGS.fps)) {
          MAX_WIDTH = input.width;
          QUALITY = input.quality;
          FRAME_MS = Math.round(1000 / input.fps);
          reframe = true;
        } else if (input?.type === "viewport" && input.mode === "phone" && within(input.width, PHONE.width) && within(input.height, PHONE.height)) {
          // Only the viewport size changes; the tab keeps its own user agent. A failed override leaves the view as it was.
          emulated = true;
          zoomLevel = 100; zoomCenter = null;
          try { await page.cdp("Emulation.setDeviceMetricsOverride", { width: input.width, height: input.height, deviceScaleFactor: 0, mobile: true }); } catch {}
          reframe = true;
        } else if (input?.type === "viewport" && input.mode === "desktop") {
          try { await page.cdp("Emulation.clearDeviceMetricsOverride", {}); emulated = false; } catch {}
          zoomLevel = 100; zoomCenter = null;
          reframe = true;
        }
      }
      if (stopped) break;
      if (reframe) {
        // A new picture size or viewport is announced at once, and the next frame goes out even if the page looks the same.
        size = await measure();
        send({ t: "ready", w: size.frameWidth, h: size.frameHeight });
        lastFrame = "";
      } else if (++tick % 8 === 0) {
        const next = await measure();
        if (next.width !== size.width || next.height !== size.height || next.clipWidth !== size.clipWidth || next.clipHeight !== size.clipHeight || next.dpr !== size.dpr) { size = next; send({ t: "ready", w: size.frameWidth, h: size.frameHeight }); }
      }
      // A clip is in page coordinates, so it follows the scroll position; at x 0, y 0 a scrolled page would come out blank.
      // While the page is still scrolling the picture would be torn, so that frame is skipped and the settled one is sent.
      const scrollAt = async () => { const m = await page.cdp("Page.getLayoutMetrics", {}); const v = m.cssVisualViewport ?? m.visualViewport; return { x: Number(v.pageX) || 0, y: Number(v.pageY) || 0 }; };
      const at = await scrollAt();
      clampCenter();
      const region = zoomLevel > 100 && zoomCenter
        ? { x: at.x + zoomCenter.x - size.clipWidth * 50 / zoomLevel, y: at.y + zoomCenter.y - size.clipHeight * 50 / zoomLevel, width: size.clipWidth * 100 / zoomLevel, height: size.clipHeight * 100 / zoomLevel }
        : { x: at.x, y: at.y, width: size.clipWidth, height: size.clipHeight };
      // A zoomed region is sent at up to the chosen picture width, so its pixels are the region's own, not a crop of a small frame.
      const targetWidth = zoomLevel > 100 ? Math.min(MAX_WIDTH, Math.max(size.frameWidth, Math.round(region.width * size.scale * size.dpr))) : size.frameWidth;
      let shot = await page.cdp("Page.captureScreenshot", {
        format: "jpeg", quality: QUALITY, captureBeyondViewport: false,
        clip: { x: region.x, y: region.y, width: region.width, height: region.height, scale: targetWidth / region.width / size.dpr * scaleFix },
      });
      const after = await scrollAt();
      if (after.x !== at.x || after.y !== at.y) shot = null;
      if (shot && typeof shot.data === "string") {
        lastRegion = region;
        lastPage = at;
        const actual = jpegSize(shot.data);
        if (actual && actual.w > 0 && actual.h > 0) {
          framePx = actual;
          // Correct the capture scale toward the target width whatever this Chrome does with devicePixelRatio.
          if (Math.abs(actual.w - targetWidth) > Math.max(2, targetWidth * 0.02)) {
            scaleFix = Math.max(0.25, Math.min(4, scaleFix * targetWidth / actual.w));
            lastFrame = "";
          }
        }
      }
      const same = shot && shot.data === lastFrame;
      // An unchanged picture is not sent again, except as a keepalive every KEEPALIVE_MS so the viewer knows it is still current.
      if (shot && typeof shot.data === "string" && (!same || Date.now() - lastSent >= KEEPALIVE_MS)) { send({ t: "frame", data: shot.data }); lastFrame = shot.data; lastSent = Date.now(); }
      // Input that came in while capturing is handled without a pause. Right after an input the page is looked at again soon, so its effect
      // shows quickly; an unchanged page with no recent input is sampled at half rate. A new input or a stop cuts any pause short.
      if (queue.length || stopped) continue;
      await sleep(!shot ? Math.round(FRAME_MS / 3) : handled ? Math.min(FRAME_MS, 100) : same && Date.now() - lastInput > 3000 ? FRAME_MS * 2 : FRAME_MS);
    }
  } catch (error) {
    stop(error && error.reason === "no_tab" ? "no_tab" : "page_gone");
  } finally {
    // A phone-sized view was only for the viewer: the tab goes back at its own size.
    if (emulated) { try { await page.cdp("Emulation.clearDeviceMetricsOverride", {}); } catch {} }
    try {
      if (ownership === "user") await task.finish({ keep: "all" });
      else await task.handOff();
    } catch {}
    send({ t: "end", reason: endReason });
    socket.end();
  }
}
`;
}

export type TakeoverEndReason = "stopped" | "space_missing" | "space_busy" | "no_tab" | "page_gone" | "bad_message" | "failed";
export interface TakeoverSessionEvents {
  onReady(size: { width: number; height: number }): void;
  onFrame(jpeg: Buffer): void;
  onEnd(reason: TakeoverEndReason): void;
}
export interface EgoSpawn { script: string; signal: AbortSignal }
export interface EgoTakeoverDeps {
  spawnEgo?: (run: EgoSpawn) => ChildProcess;
  readSpaces?: (signal: AbortSignal) => Promise<string>;
}

const END_REASONS: readonly TakeoverEndReason[] = ["stopped", "space_missing", "space_busy", "no_tab", "page_gone", "bad_message", "failed"];
const defaultSpawn = ({ script, signal }: EgoSpawn): ChildProcess => {
  const child = spawn(EGO, ["nodejs"], { stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" } });
  const kill = () => { child.kill("SIGKILL"); };
  signal.addEventListener("abort", kill, { once: true });
  child.once("close", () => signal.removeEventListener("abort", kill));
  child.stdin?.on("error", () => undefined);
  child.stdin?.end(script);
  return child;
};

const defaultReadSpaces = (signal: AbortSignal): Promise<string> => new Promise((resolve, reject) => {
  // ego lite routes the script's console to the child's stderr.
  const child = spawn(EGO, ["nodejs"], { stdio: ["pipe", "ignore", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" }, signal });
  let out = "";
  child.stderr.on("data", (chunk: Buffer) => { if (out.length < 262_144) out += chunk.toString("utf8"); });
  child.on("error", reject);
  child.on("close", () => resolve(out));
  child.stdin.on("error", () => undefined);
  child.stdin.end(buildSpacesScript());
});

export async function listTakeoverSpaces(deps: EgoTakeoverDeps = {}, signal = AbortSignal.timeout(20_000)): Promise<TakeoverSpace[]> {
  const out = await (deps.readSpaces ?? defaultReadSpaces)(signal);
  // ego lite may print notice lines (e.g. "[ego-browser:notice] update available") on the same
  // stderr stream before the JSON line; take the first line that actually parses as an array.
  let parsed: unknown = [];
  for (const line of out.trim().split("\n")) {
    try { const value: unknown = JSON.parse(line); if (Array.isArray(value)) { parsed = value; break; } } catch { /* notice line */ }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item): TakeoverSpace[] => {
    if (!item || typeof item !== "object") return [];
    const space = item as Record<string, unknown>;
    if (!Number.isSafeInteger(space.id) || typeof space.ownership !== "string") return [];
    return [{
      id: space.id as number,
      name: typeof space.name === "string" ? space.name : "",
      ownership: space.ownership,
      controllable: (CONTROLLABLE_OWNERSHIP as readonly string[]).includes(space.ownership),
      ...(typeof space.title === "string" ? { title: space.title } : {}),
    }];
  });
}

/** One live session. The script is the only peer the socket accepts; a second connection is refused. */
export class EgoTakeoverSession {
  private socket: Socket | undefined;
  private server: Server | undefined;
  private ended = false;
  private stopping = false;
  private readonly abort = new AbortController();

  private constructor(private readonly events: TakeoverSessionEvents, private readonly dir: string) {}

  static async start(spaceId: number, events: TakeoverSessionEvents, deps: EgoTakeoverDeps = {}, signal?: AbortSignal): Promise<EgoTakeoverSession> {
    if (!Number.isSafeInteger(spaceId) || spaceId < 0) throw new Error("spaceId must be a task space id.");
    const dir = await mkdtemp(join(tmpdir(), "frely-takeover-"));
    const session = new EgoTakeoverSession(events, dir);
    try { await session.open(spaceId, deps, signal); } catch (error) { session.finish("failed"); throw error; }
    return session;
  }

  private async open(spaceId: number, deps: EgoTakeoverDeps, signal?: AbortSignal): Promise<void> {
    // Windows has no Unix sockets in a directory: a named pipe with the same random suffix as the private directory.
    const socketPath = process.platform === "win32" ? `\\\\.\\pipe\\${basename(this.dir)}` : join(this.dir, "s");
    const server = createServer({ allowHalfOpen: false }, (socket) => this.accept(socket));
    server.maxConnections = 1;
    this.server = server;
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socketPath, resolve); });
    if (signal) {
      if (signal.aborted) throw new Error("aborted");
      signal.addEventListener("abort", () => this.stop(), { once: true, signal: this.abort.signal });
    }
    const child = (deps.spawnEgo ?? defaultSpawn)({ script: buildSessionScript({ socketPath, spaceId }), signal: this.abort.signal });
    child.once("error", () => this.finish("failed"));
    child.once("close", () => this.finish(this.socket ? "stopped" : "failed"));
  }

  private accept(socket: Socket): void {
    if (this.socket || this.ended) { socket.destroy(); return; }
    this.socket = socket;
    this.server?.close();
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > LINE_LIMIT * 2) return this.finish("bad_message");
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.length > LINE_LIMIT) return this.finish("bad_message");
        this.handle(line);
        if (this.ended) return;
      }
    });
    socket.on("close", () => this.finish("stopped"));
    socket.on("error", () => this.finish("failed"));
  }

  private handle(line: string): void {
    let message: Record<string, unknown>;
    try { message = JSON.parse(line) as Record<string, unknown>; } catch { return this.finish("bad_message"); }
    if (message.t === "ready" && int(message.w, 8192, 1) && int(message.h, 8192, 1)) return this.events.onReady({ width: message.w, height: message.h });
    if (message.t === "frame" && typeof message.data === "string" && message.data.length % 4 === 0 && message.data.length <= LINE_LIMIT) {
      const jpeg = Buffer.from(message.data, "base64");
      if (jpeg.length <= DEVICE_RELAY_TAKEOVER_MAX_JPEG_BYTES && isTakeoverJpeg(jpeg)) this.events.onFrame(jpeg);
      return;
    }
    if (message.t === "end") return this.finish(END_REASONS.includes(message.reason as TakeoverEndReason) ? message.reason as TakeoverEndReason : "failed");
  }

  input(value: unknown): boolean {
    const input = parseTakeoverInput(value);
    if (!input || this.ended || !this.socket || this.socket.destroyed) return false;
    this.socket.write(JSON.stringify({ t: "input", input }) + "\n");
    return true;
  }

  /** Asks the script to give control back; it is killed if it has not ended within 10 seconds. */
  stop(): void {
    if (this.ended || this.stopping) return;
    this.stopping = true;
    if (this.socket && !this.socket.destroyed) this.socket.write(JSON.stringify({ t: "stop" }) + "\n");
    const kill = setTimeout(() => this.finish("stopped"), 10_000);
    kill.unref();
  }

  get active(): boolean { return !this.ended; }

  private finish(reason: TakeoverEndReason): void {
    if (this.ended) return;
    this.ended = true;
    this.socket?.destroy();
    this.server?.close();
    // A closed socket tells the script to hand control back; it gets a moment to do so before it is killed.
    setTimeout(() => this.abort.abort(), 5_000).unref();
    void rm(this.dir, { recursive: true, force: true });
    try { this.events.onEnd(reason); } catch { /* the caller's handler cannot keep the session alive */ }
  }
}
