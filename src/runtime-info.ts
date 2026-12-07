/**
 * What the compiled executable (the "runtime") tells the application it is running on. The launcher sets it before the application loads;
 * a source or npm install never has it, and falls back to the host platform.
 */
export interface RuntimeInfo {
  /** Bumped when the launcher contract or the bundled Bun changes in a way an application bundle can depend on. */
  abi: number;
  /** The compiled target, e.g. linux-x64-musl; the platform alone cannot tell the libc. */
  target: string | undefined;
  /** Set once the application module has started evaluating; a load failure after this must not fall back, or the CLI would run twice. */
  entered: boolean;
}
/** Current launcher ABI. Increase it only when an application bundle can no longer run on an older launcher. */
export const RUNTIME_ABI = 1;
export function runtimeInfo(): RuntimeInfo | undefined { return (globalThis as { __frelyRuntime?: RuntimeInfo }).__frelyRuntime; }
export function setRuntimeInfo(info: RuntimeInfo): void { (globalThis as { __frelyRuntime?: RuntimeInfo }).__frelyRuntime = info; }
