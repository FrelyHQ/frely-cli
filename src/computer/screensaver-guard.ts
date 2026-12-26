import { spawn, type ChildProcess } from "node:child_process";

/**
 * Screensaver guard (chosen over `caffeinate -d -i` always-on display):
 * while a computer-use task runs the Mac must not system-sleep, but the
 * display is allowed to go black. At the idle timeout the black screensaver
 * starts instead of a lit lock screen; waking it lands on the lock screen
 * (askForPassword with zero delay), and after a manual unlock the guard
 * re-arms (fresh caffeinate + idle timer reset) for the next task window.
 *
 * Driver consequences, measured 2026-12-26 on wyatt-mbp: with zero password
 * delay the session is locked while the saver runs, so Cua (no Locked Use)
 * cannot operate and routing must use OCU; OCU under a prepared Guardian
 * lease reads and acts normally behind the black saver. The guard therefore
 * prepares the Locked Use lease as soon as it observes the lock transition,
 * instead of leaving the broker to discover it on the next tool call.
 */

export interface ScreensaverPolicy {
  /** Seconds of inactivity before the black screensaver starts. */
  readonly idleTimeSeconds: number;
  /** Require the password when waking the saver (wake -> lock screen). */
  readonly askForPassword: boolean;
  /** Grace seconds after saver start before a password is required. 0 = wake always locks. */
  readonly askForPasswordDelaySeconds: number;
  /** Screensaver module; FloatingMessage with an empty message renders a black screen. */
  readonly moduleName: string;
  readonly modulePath: string;
}

export const BLACK_SCREENSAVER_POLICY: ScreensaverPolicy = {
  idleTimeSeconds: 300,
  askForPassword: true,
  askForPasswordDelaySeconds: 0,
  moduleName: "FloatingMessage",
  modulePath: "/System/Library/Screen Savers/FloatingMessage.saver",
};

/**
 * caffeinate arguments for the task window: `-i` blocks idle system sleep
 * only. Deliberately no `-d`: the display may sleep / show the black saver,
 * which is the whole point of the screensaver scheme over always-on.
 */
export function caffeinateArgs(pid: number): string[] {
  return ["-i", "-w", String(pid)];
}

/** `defaults` argv sets that install the policy for the current user/host. */
export function screensaverDefaultsCommands(policy: ScreensaverPolicy = BLACK_SCREENSAVER_POLICY): string[][] {
  return [
    ["-currentHost", "write", "com.apple.screensaver", "idleTime", "-int", String(policy.idleTimeSeconds)],
    ["-currentHost", "write", "com.apple.screensaver", "moduleDict", "-dict",
      "moduleName", policy.moduleName, "path", policy.modulePath, "type", "0"],
    ["write", "com.apple.screensaver", "askForPassword", "-int", policy.askForPassword ? "1" : "0"],
    ["write", "com.apple.screensaver", "askForPasswordDelay", "-int", String(policy.askForPasswordDelaySeconds)],
  ];
}

export interface ScreensaverDefaults {
  idleTimeSeconds?: number;
  askForPassword?: boolean;
  askForPasswordDelaySeconds?: number;
  moduleName?: string;
}

/** Parse `defaults read com.apple.screensaver` (+ ByHost idleTime/moduleDict) output. */
export function parseScreensaverDefaults(raw: string): ScreensaverDefaults {
  const out: { -readonly [K in keyof ScreensaverDefaults]: ScreensaverDefaults[K] } = {};
  const idle = /idleTime\s*=\s*(\d+)/u.exec(raw);
  if (idle) out.idleTimeSeconds = Number(idle[1]);
  const ask = /askForPassword\s*=\s*(\d+)/u.exec(raw);
  if (ask) out.askForPassword = ask[1] !== "0";
  const delay = /askForPasswordDelay\s*=\s*(\d+)/u.exec(raw);
  if (delay) out.askForPasswordDelaySeconds = Number(delay[1]);
  const moduleName = /moduleName\s*=\s*"?([\w -]+?)"?\s*;/u.exec(raw);
  if (moduleName) out.moduleName = moduleName[1]!.trim();
  return out;
}

export function screensaverPolicySatisfied(
  current: ScreensaverDefaults,
  policy: ScreensaverPolicy = BLACK_SCREENSAVER_POLICY,
): boolean {
  return current.idleTimeSeconds === policy.idleTimeSeconds
    && current.askForPassword === policy.askForPassword
    && current.askForPasswordDelaySeconds === policy.askForPasswordDelaySeconds
    && current.moduleName === policy.moduleName;
}

export type GuardAction = "arm-caffeinate" | "prepare-locked-use-lease" | "rearm-after-unlock" | "none";

/**
 * Pure transition table. `previousLocked` is null before the first probe.
 * - unlocked -> locked (saver timeout or manual lock): prepare the OCU lease
 *   so locked routing works behind the black saver.
 * - locked -> unlocked (owner woke and authenticated): re-arm the guard.
 * - steady states: nothing (caffeinate -w already covers the task window).
 */
export function guardTransition(previousLocked: boolean | null, locked: boolean | null): GuardAction {
  if (locked === null || previousLocked === null) return "none";
  if (!previousLocked && locked) return "prepare-locked-use-lease";
  if (previousLocked && !locked) return "rearm-after-unlock";
  return "none";
}

export interface ScreensaverGuardDeps {
  /** Tri-state lock probe (true/false/null-unknown). */
  readonly probeLocked: () => Promise<boolean | null>;
  /** Prepare the OCU Locked Use lease; failures are swallowed by the guard. */
  readonly prepareLockedUse?: () => Promise<unknown>;
  readonly spawnCaffeinate?: (pid: number) => ChildProcess | undefined;
  /** Declare user activity briefly to reset the screensaver idle timer on re-arm. */
  readonly resetIdleTimer?: () => void;
  readonly pollMs?: number;
  readonly pid?: number;
}

function defaultSpawnCaffeinate(pid: number): ChildProcess | undefined {
  if (process.platform !== "darwin") return undefined;
  try {
    const child = spawn("caffeinate", caffeinateArgs(pid), { stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
    return child;
  } catch { return undefined; }
}

function defaultResetIdleTimer(): void {
  if (process.platform !== "darwin") return;
  try {
    const child = spawn("caffeinate", ["-u", "-t", "1"], { stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch { /* best effort */ }
}

/**
 * Arms the screensaver scheme for one computer-use server lifetime:
 * caffeinate -i (no -d) for the task window, lock-transition watching,
 * lease preparation on lock, and re-arm after manual unlock. Never throws.
 */
export class ScreensaverGuard {
  private caffeinate: ChildProcess | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private previousLocked: boolean | null = null;
  private stopped = false;

  constructor(private readonly deps: ScreensaverGuardDeps) {}

  start(): void {
    this.armCaffeinate();
    const pollMs = this.deps.pollMs ?? 15_000;
    this.timer = setInterval(() => { void this.poll(); }, pollMs);
    this.timer.unref?.();
    void this.poll();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    try { this.caffeinate?.kill(); } catch { /* already gone */ }
    this.caffeinate = undefined;
  }

  private armCaffeinate(): void {
    try { this.caffeinate?.kill(); } catch { /* already gone */ }
    const spawnFn = this.deps.spawnCaffeinate ?? defaultSpawnCaffeinate;
    try { this.caffeinate = spawnFn(this.deps.pid ?? process.pid); } catch { this.caffeinate = undefined; }
  }

  /** One probe cycle; exposed for tests. Returns the action taken. */
  async poll(): Promise<GuardAction> {
    if (this.stopped) return "none";
    let locked: boolean | null;
    try { locked = await this.deps.probeLocked(); } catch { locked = null; }
    const action = guardTransition(this.previousLocked, locked);
    if (locked !== null) this.previousLocked = locked;
    if (action === "prepare-locked-use-lease") {
      try { await this.deps.prepareLockedUse?.(); } catch { /* routing surfaces lease state on call */ }
    } else if (action === "rearm-after-unlock") {
      this.armCaffeinate();
      try { (this.deps.resetIdleTimer ?? defaultResetIdleTimer)(); } catch { /* best effort */ }
    }
    return action;
  }
}
