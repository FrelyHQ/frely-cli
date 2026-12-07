import { runtimeInfo } from "./runtime-info.js";
// First import of the entry point: runs before any other module, so a bundle that fails to load never counts as entered.
const info = runtimeInfo();
if (info) info.entered = true;
