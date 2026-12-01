import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { basename, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { pathProtection, type PathProtection } from "../runtime/protected-paths.js";
import { folderPageHtml } from "./folder-page.js";

/**
 * The read-only file server behind `frely service share --type folder`. It listens on 127.0.0.1 only; frpc reaches it through the share
 * gateway, and the edge checks who may open the link. It serves the browse page at `/`, a JSON listing and raw bytes. Which file shows
 * inline is the page's choice, sent here as `?type=` and honoured only for the safe types below. Everything else is a download with
 * `nosniff`, so a shared HTML or SVG file never runs as a page.
 *
 * GET /                                                 (the browse page)
 * GET /_list?path=<relative dir>&offset=<n>&limit=<n>&sort=name|size|mtime&order=asc|desc
 * GET /_file?path=<relative file>[&type=<mime>]      (Range supported)
 */
export const FOLDER_LIST_MAX = 500;
export const FOLDER_LIST_DEFAULT = 100;
/** Types a viewer may ask to see inline. The page chooses; this list is the only thing the device trusts. */
export const FOLDER_INLINE_TYPES: ReadonlySet<string> = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp",
  "video/mp4", "video/webm", "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm", "text/plain",
]);

export interface FolderEntry { readonly name: string; readonly type: "dir" | "file"; readonly bytes: number; readonly mtime: string }
export interface FolderListing { readonly path: string; readonly total: number; readonly offset: number; readonly entries: readonly FolderEntry[] }

/** Roots that must never be shared: the home directory, `/`, and top-level system directories (the web-granted workspace rule, D9). */
export function rootRefusal(root: string): string | null {
  const real = resolve(root);
  const home = resolve(homedir());
  if (real === parse(real).root || real === home || real === resolve(home, "..")) return "That folder is too broad to share.";
  const parts = real.split(sep).filter(Boolean);
  if (parts.length === 1 && process.platform !== "win32") return "That folder is too broad to share.";
  if (parts.length === 2 && (parts[0] === "Users" || parts[0] === "home") && parts[1] === basename(home)) return "That folder is too broad to share.";
  return null;
}

export interface FolderServer { readonly port: number; readonly root: string; close(): Promise<void> }

export interface FolderServerOptions {
  readonly root: string;
  readonly protection?: PathProtection;
}

function refuse(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent) { response.destroy(); return; }
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", });
  response.end(`${message}\n`);
}

const hidden = (name: string): boolean => name.startsWith(".");

/** The path under the root, or null when it escapes it, names a dot file, or is protected. Symlinks are resolved and must stay inside. */
export async function resolveInside(root: string, requested: string, protection: PathProtection): Promise<string | null> {
  if (requested.includes("\0") || isAbsolute(requested)) return null;
  const parts = requested.split(/[\\/]+/u).filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === ".." || hidden(part))) return null;
  const lexical = join(root, ...parts);
  let real: string;
  try { real = await realpath(lexical); } catch { return null; }
  const inside = relative(root, real);
  if (inside.startsWith("..") || isAbsolute(inside)) return null;
  if (inside.split(sep).some((part) => part !== "" && hidden(part))) return null;
  if (protection.readBlocked(real)) return null;
  return real;
}

export async function listFolder(root: string, requested: string, query: { offset?: number; limit?: number; sort?: string; order?: string }, protection: PathProtection): Promise<FolderListing | null> {
  const dir = await resolveInside(root, requested, protection);
  if (dir === null) return null;
  const info = await stat(dir).catch(() => null);
  if (!info?.isDirectory()) return null;
  const entries: FolderEntry[] = [];
  for (const name of await readdir(dir)) {
    if (hidden(name)) continue;
    const full = join(dir, name);
    const target = await resolveInside(root, relative(root, join(dir, name)), protection);
    if (target === null) continue;
    const entry = await lstat(full).then(() => stat(target)).catch(() => null);
    if (!entry || (!entry.isDirectory() && !entry.isFile())) continue;
    entries.push({ name, type: entry.isDirectory() ? "dir" : "file", bytes: entry.isDirectory() ? 0 : entry.size, mtime: entry.mtime.toISOString() });
  }
  const sort = query.sort === "size" || query.sort === "mtime" ? query.sort : "name";
  const direction = query.order === "desc" ? -1 : 1;
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    const delta = sort === "size" ? a.bytes - b.bytes : sort === "mtime" ? a.mtime.localeCompare(b.mtime) : a.name.localeCompare(b.name);
    return delta * direction || a.name.localeCompare(b.name);
  });
  const offset = Math.max(0, Math.floor(query.offset ?? 0));
  const limit = Math.min(FOLDER_LIST_MAX, Math.max(1, Math.floor(query.limit ?? FOLDER_LIST_DEFAULT)));
  return { path: relative(root, dir).split(sep).join("/"), total: entries.length, offset, entries: entries.slice(offset, offset + limit) };
}

function parseRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  let start: number, end: number;
  if (match[1] === "") { const suffix = Number(match[2]); start = Math.max(0, size - suffix); end = size - 1; }
  else { start = Number(match[1]); end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1); }
  return start > end || start >= size ? "invalid" : { start, end };
}

async function serveFile(root: string, query: URLSearchParams, request: IncomingMessage, response: ServerResponse, protection: PathProtection): Promise<void> {
  const file = await resolveInside(root, query.get("path") ?? "", protection);
  const info = file === null ? null : await stat(file).catch(() => null);
  if (file === null || !info?.isFile()) return refuse(response, 404, "Not found");
  const type = query.get("type") ?? "";
  const inline = FOLDER_INLINE_TYPES.has(type);
  const range = parseRange(request.headers.range, info.size);
  if (range === "invalid") { response.writeHead(416, { "content-range": `bytes */${info.size}`, "cache-control": "no-store" }); response.end(); return; }
  const name = encodeURIComponent(basename(file)).replace(/[!'()*]/gu, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const headers: Record<string, string | number> = {
    "content-type": inline ? type : "application/octet-stream",
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${name}`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin",
    "accept-ranges": "bytes",
    "cache-control": "no-store",
    "last-modified": info.mtime.toUTCString(),
  };
  if (range) {
    response.writeHead(206, { ...headers, "content-range": `bytes ${range.start}-${range.end}/${info.size}`, "content-length": range.end - range.start + 1 });
  } else response.writeHead(200, { ...headers, "content-length": info.size });
  if (request.method === "HEAD" || info.size === 0) { response.end(); return; }
  const stream = createReadStream(file, range ? { start: range.start, end: range.end } : {});
  stream.once("error", () => response.destroy());
  response.once("close", () => stream.destroy());
  stream.pipe(response);
}

export async function startFolderServer(options: FolderServerOptions): Promise<FolderServer> {
  const root = await realpath(options.root);
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error("The shared path must be a folder.");
  const refusal = rootRefusal(root);
  if (refusal) throw new Error(refusal);
  const protection = options.protection ?? pathProtection();
  if (protection.readBlocked(root)) throw new Error("That folder holds credentials and cannot be shared.");
  const server: Server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "GET" && request.method !== "HEAD") return refuse(response, 405, "Read only");
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/_list") {
        const listing = await listFolder(root, url.searchParams.get("path") ?? "", {
          offset: Number(url.searchParams.get("offset") ?? 0) || 0, limit: Number(url.searchParams.get("limit") ?? 0) || FOLDER_LIST_DEFAULT,
          ...(url.searchParams.get("sort") ? { sort: url.searchParams.get("sort")! } : {}), ...(url.searchParams.get("order") ? { order: url.searchParams.get("order")! } : {}),
        }, protection);
        if (!listing) return refuse(response, 404, "Not found");
        response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        response.end(request.method === "HEAD" ? undefined : JSON.stringify(listing));
        return;
      }
      if (url.pathname === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
          "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self'; media-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" });
        response.end(request.method === "HEAD" ? undefined : folderPageHtml(basename(root) || "folder"));
        return;
      }
      if (url.pathname === "/_file") return serveFile(root, url.searchParams, request, response, protection);
      refuse(response, 404, "Not found");
    })().catch(() => refuse(response, 500, "Could not read the folder."));
  });
  server.requestTimeout = 0;
  server.headersTimeout = 30_000;
  const port = await new Promise<number>((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("The folder server has no port."));
      resolvePort(address.port);
    });
  });
  return { port, root, close: () => new Promise<void>((done) => { server.close(() => done()); server.closeAllConnections(); }) };
}
