#!/usr/bin/env node
// Entry point of the compiled executable. The application normally compiled into it can be replaced by a newer bundle downloaded beside the
// executable (see app-overlay.ts), so an update need not download the whole runtime again.
import { pathToFileURL } from "node:url";
import { selectOverlay } from "./app-overlay.js";
import { RUNTIME_ABI, setRuntimeInfo, type RuntimeInfo } from "./runtime-info.js";
import { VERSION } from "./version.js";

declare const FRELY_BUILD_TARGET: string | undefined;
const info: RuntimeInfo = { abi: RUNTIME_ABI, target: typeof FRELY_BUILD_TARGET === "string" ? FRELY_BUILD_TARGET : undefined, entered: false };
setRuntimeInfo(info);

// FRELY_APP_PATH runs one given bundle (an update tries a downloaded bundle this way before installing it); FRELY_NO_APP_OVERLAY ignores any.
const explicit = process.env.FRELY_APP_PATH ? { path: process.env.FRELY_APP_PATH } : undefined;
const overlay = explicit ?? (process.env.FRELY_NO_APP_OVERLAY ? undefined : await selectOverlay(process.execPath, VERSION, RUNTIME_ABI).catch(() => undefined));
if (overlay) {
  try { await import(pathToFileURL(overlay.path).href); }
  catch (error) {
    // A bundle that never started (corrupt or incompatible) must not take the CLI down: run the compiled-in application instead.
    if (info.entered) throw error;
    await import("./index.js");
  }
} else await import("./index.js");
