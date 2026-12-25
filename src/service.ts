import { execFile as execFileCallback, spawn } from "node:child_process";
import { chmod, mkdir, open, readFile, realpath, rename, rm, stat, truncate, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { cliLaunchArguments, IS_STANDALONE } from "./cli-launch.js";
import { windowsService } from "./service-windows.js";

const execFile = promisify(execFileCallback);
export const SERVICE_AUTH_REQUIRED = 77;
const LABEL = "cloud.frely.cli-mcp";
export interface McpServiceInfo { installed: boolean; active: boolean; platform: string; workspace?: string; definitionPath?: string; pid?: number; detached?: boolean; logPath?: string; crontab?: string }

/** Development data directories (`--data-dir`) never register OS services: the launchd/systemd names are shared by the whole machine. */
const noService = (): McpServiceInfo | null => process.env.FRELY_DATA_DIR ? { installed: false, active: false, platform: process.platform } : null;

export async function installMcpService(workspaceInput: string): Promise<McpServiceInfo> {
  return installDeviceRelayService(workspaceInput);
}
/** `standby`: the computer is not controlled (never enabled, or turned off); the service only serves local Providers and waits for the web to turn remote control on. */
export async function installDeviceRelayService(workspaceInput?: string, options: { standby?: boolean } = {}): Promise<McpServiceInfo> {
  const skipped = noService();
  if (skipped) return skipped;
  const existing = await readServiceConfig();
  const workspace = options.standby ? undefined : workspaceInput ? await realpath(resolve(workspaceInput)) : existing?.workspace;
  const entry = IS_STANDALONE ? process.execPath : await realpath(process.argv[1] ?? "");
  const stateDir = frelyStateDir();
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(stateDir, 0o700);
  const command = serviceLaunchArguments(entry, workspace);
  await writeServiceConfig(workspace);
  if (process.platform === "darwin") {
    const path = launchAgentPath();
    await writeDefinition(path, launchAgentPlist(command, stateDir));
    const domain = `gui/${process.getuid?.() ?? 0}`;
    await execFile("launchctl", ["bootout", domain, path]).catch(() => undefined);
    await execFile("launchctl", ["bootstrap", domain, path]);
    await execFile("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`]);
  } else if (process.platform === "linux") {
    if (!await hasSystemdUserManager()) return startDetachedRelay(command);
    await writeDefinition(systemdUnitPath(), systemdUnit(command));
    await execFile("systemctl", ["--user", "daemon-reload"]);
    await execFile("systemctl", ["--user", "enable", "--now", "frely-mcp.service"]);
    await execFile("systemctl", ["--user", "restart", "frely-mcp.service"]);
    const warning = await ensureLinger();
    if (warning) process.stderr.write(`${warning}\n`);
  } else if (process.platform === "win32") {
    await windowsService("install", command, undefined, serviceLogPath());
  } else throw new Error("Device Relay background services support macOS, Windows and Linux.");
  return serviceStatus();
}
/**
 * Points an existing background service at this copy of frely (installers run it after replacing another copy). The service keeps its
 * mode (standby or full) and workspace. A service saved for another data directory is left alone: adopting it would switch identities.
 */
export async function adoptMcpService(): Promise<"adopted" | "current" | "none" | "other-data-dir"> {
  if (noService() || process.platform === "win32") return "none";
  const command = await serviceCommand().catch(() => null);
  if (!command || command.length < 2) return "none";
  const configHome = command[command.indexOf("--service-config-home") + 1];
  if (command.includes("--service-config-home") && configHome && resolve(configHome) !== resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"))) return "other-data-dir";
  const entry = IS_STANDALONE ? process.execPath : await realpath(process.argv[1] ?? "");
  const program = command.indexOf("mcp") > 0 ? command[command.indexOf("mcp") - 1]! : command[0]!;
  if (await realpath(program).catch(() => program) === entry) return "current";
  await installDeviceRelayService(undefined, { standby: command.includes("--standby") });
  return "adopted";
}
export async function startMcpService(): Promise<McpServiceInfo> {
  const skipped = noService();
  if (skipped) return skipped;
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    await execFile("launchctl", ["bootstrap", domain, launchAgentPath()]).catch(async () => {
      await execFile("launchctl", ["kickstart", "-k", `${domain}/${LABEL}`]);
    });
  } else if (process.platform === "linux") await execFile("systemctl", ["--user", "start", "frely-mcp.service"]);
  else if (process.platform === "win32") await windowsService("start");
  else throw new Error("Background service is unsupported on this platform.");
  return serviceStatus();
}
export async function stopMcpService(): Promise<McpServiceInfo> {
  const skipped = noService();
  if (skipped) return skipped;
  if (process.platform === "darwin") await execFile("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}`, launchAgentPath()]).catch(() => undefined);
  else if (process.platform === "linux") {
    if (!await stopDetachedRelay() && await fileExists(systemdUnitPath())) await execFile("systemctl", ["--user", "stop", "frely-mcp.service"]);
  } else if (process.platform === "win32") await windowsService("stop");
  else throw new Error("Background service is unsupported on this platform.");
  return serviceStatus();
}
export async function uninstallMcpService(): Promise<void> {
  if (noService()) return;
  if (process.platform === "win32") await windowsService("uninstall");
  else {
    await stopMcpService();
    if (process.platform === "darwin") await rm(launchAgentPath(), { force: true });
    else if (process.platform === "linux" && await fileExists(systemdUnitPath())) {
      await execFile("systemctl", ["--user", "disable", "frely-mcp.service"]);
      await rm(systemdUnitPath(), { force: true });
      await execFile("systemctl", ["--user", "daemon-reload"]);
    }
  }
  await rm(serviceConfigPath(), { force: true });
}
/** What a fresh login does to a background service that is already installed. */
export type ServiceWake = "nudged" | "started" | "none";
/**
 * After a new login, an installed service may be stopped (it exits when its login expired) or sitting in its reconnect delay with the old
 * login. Starts a stopped one with its saved mode and workspace, and asks a running one (same SIGUSR2 as `frely doctor`) to reconnect now.
 */
export async function wakeInstalledService(
  deps: { status: () => Promise<McpServiceInfo>; start: () => Promise<unknown>; signal: (pid: number) => boolean } = {
    status: serviceStatus,
    start: async () => { const config = await readServiceConfig(); await installDeviceRelayService(config?.workspace, { standby: !config?.workspace }); },
    signal: (pid) => { if (process.platform === "win32") return false; try { process.kill(pid, "SIGUSR2"); return true; } catch { return false; } },
  },
): Promise<ServiceWake> {
  const status = await deps.status();
  if (!status.installed) return "none";
  if (status.active) return status.pid && deps.signal(status.pid) ? "nudged" : "none";
  await deps.start();
  return "started";
}
export async function serviceStatus(): Promise<McpServiceInfo> {
  const skipped = noService();
  if (skipped) return skipped;
  const config = await readServiceConfig();
  const common = { platform: process.platform, ...(config?.workspace ? { workspace: config.workspace } : {}) };
  if (process.platform === "win32") return { ...common, ...await windowsService("status") };
  if (process.platform === "darwin") {
    const path = launchAgentPath(), installed = await fileExists(path);
    const output = installed ? await execFile("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${LABEL}`]).then(({ stdout }) => stdout, () => "") : "";
    const pid = Number(/\bpid = (\d+)/u.exec(output)?.[1]) || undefined;
    const active = Boolean(pid || /\bstate = running/u.test(output));
    return { ...common, installed, active, ...(pid ? { pid } : {}), ...(installed ? { definitionPath: path } : {}) };
  }
  if (process.platform === "linux") {
    const path = systemdUnitPath(), installed = await fileExists(path);
    const detached = installed ? undefined : await detachedRelayPid();
    if (detached) return { ...common, installed: false, active: true, pid: detached, detached: true, logPath: serviceLogPath() };
    const active = installed && await execFile("systemctl", ["--user", "is-active", "--quiet", "frely-mcp.service"]).then(() => true, () => false);
    const pid = active ? await execFile("systemctl", ["--user", "show", "--property=MainPID", "--value", "frely-mcp.service"]).then(({ stdout }) => Number(stdout.trim()) || undefined, () => undefined) : undefined;
    return { ...common, installed, active, ...(pid ? { pid } : {}), ...(installed ? { definitionPath: path } : {}) };
  }
  return { ...common, installed: false, active: false };
}

type Run = (file: string, args: string[]) => Promise<{ stdout: string }>;
const run: Run = async (file, args) => ({ stdout: String((await execFile(file, args)).stdout) });

/** Containers and minimal hosts often have no systemd user manager; the service cannot be installed there. */
export async function assertSystemdUserManager(exec: Run = run): Promise<void> {
  await exec("systemctl", ["--user", "show-environment"]).catch(() => {
    throw new Error("No systemd user manager is available (`systemctl --user` failed), so Frely cannot install its background service here. Run `frely mcp serve` in the foreground, or under your own process manager, to keep this device online.");
  });
}

const hasSystemdUserManager = async (exec: Run = run): Promise<boolean> => assertSystemdUserManager(exec).then(() => true, () => false);

/** Detached fallback: `mcp serve` as our own background process, tracked by a pid file; it does not survive a reboot. */
export interface DetachedDeps { spawn: typeof spawn; alive: (pid: number) => Promise<boolean>; settleMs: number; pidFile: string; logPath: string }
const detachedDeps = (): DetachedDeps => ({ spawn, alive: isRelayProcess, settleMs: 1000, pidFile: join(frelyStateDir(), "mcp.pid"), logPath: serviceLogPath() });
async function isRelayProcess(pid: number): Promise<boolean> {
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; }
  const cmdline = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => null); // Guards against a recycled pid.
  return cmdline === null || cmdline.includes("serve");
}
export async function detachedRelayPid(deps: Pick<DetachedDeps, "alive" | "pidFile"> = detachedDeps()): Promise<number | undefined> {
  const pid = Number((await readFile(deps.pidFile, "utf8").catch(() => "")).trim());
  return Number.isSafeInteger(pid) && pid > 0 && await deps.alive(pid) ? pid : undefined;
}
export async function stopDetachedRelay(deps: Pick<DetachedDeps, "alive" | "pidFile"> = detachedDeps()): Promise<boolean> {
  const pid = await detachedRelayPid(deps);
  if (!pid) return false;
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 50 && await deps.alive(pid); i++) await new Promise((done) => setTimeout(done, 100));
  await rm(deps.pidFile, { force: true });
  return true;
}
export async function startDetachedRelay(command: string[], deps: DetachedDeps = detachedDeps()): Promise<McpServiceInfo> {
  await stopDetachedRelay(deps); // Matches `systemctl restart`: callers reinstall to pick up a new workspace.
  await mkdir(dirname(deps.logPath), { recursive: true, mode: 0o700 });
  const log = await open(deps.logPath, "a", 0o600);
  let pid: number | undefined;
  try {
    const child = deps.spawn(command[0]!, command.slice(1), { detached: true, stdio: ["ignore", log.fd, log.fd], env: process.env });
    child.on("error", () => undefined);
    child.unref();
    pid = child.pid;
  } finally { await log.close(); }
  await new Promise((done) => setTimeout(done, deps.settleMs));
  if (!pid || !await deps.alive(pid)) throw new Error(`The background process exited right away. See ${deps.logPath}.`);
  await writeFile(deps.pidFile, `${pid}\n`, { mode: 0o600 });
  const crontab = `@reboot ${command.map(shellQuote).join(" ")} >> ${shellQuote(deps.logPath)} 2>&1`;
  process.stderr.write(`No systemd user manager here, so Frely started the device in the background itself (pid ${pid}; log: ${deps.logPath}).\nThe device is online now but will not restart after a reboot. To start it at boot, add this line with \`crontab -e\`:\n${crontab}\n`);
  return { installed: false, active: true, platform: process.platform, pid, detached: true, logPath: deps.logPath, crontab };
}
const shellQuote = (value: string): string => /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replace(/'/gu, `'\\''`)}'`;

/**
 * Without lingering, systemd stops user services when the last session (an SSH login) ends.
 * Enabling it for oneself is often allowed; returns a warning when it stays off.
 */
export async function ensureLinger(exec: Run = run, user = currentUser()): Promise<string | null> {
  if (!user) return null;
  await exec("loginctl", ["enable-linger", user]).catch(() => undefined);
  const linger = await exec("loginctl", ["show-user", user, "-p", "Linger"]).then(({ stdout }) => stdout.trim(), () => "");
  if (linger === "Linger=yes") return null;
  return `Warning: lingering is off for ${user}, so this device goes offline when your SSH session ends. Run \`sudo loginctl enable-linger ${user}\` to keep it online.`;
}
function currentUser(): string | undefined {
  try { return userInfo().username || process.env.USER; } catch { return process.env.USER; }
}

/** Service definitions carry configuration paths and storage mode, not encryption keys. */
export function serviceLaunchArguments(entry: string, workspace?: string): string[] {
  const mode = process.env.FRELY_CREDENTIAL_KEY !== undefined ? "encrypted-file" : process.env.FRELY_CREDENTIAL_STORE ?? "auto";
  return cliLaunchArguments(entry, ["mcp", "serve", "--service-config-home", resolve(process.env.XDG_CONFIG_HOME || join(homedir(), ".config")),
    "--service-credential-store", mode, ...(workspace ? ["--workspace", workspace] : ["--standby"])]);
}
/** launchd appends to this file for the life of the service, so it is trimmed in place at startup rather than rotated. */
export function serviceLogPath(): string { return join(frelyStateDir(), "mcp.log"); }
export async function trimServiceLog(path = serviceLogPath(), maxBytes = 5_000_000, keepBytes = 1_000_000): Promise<void> {
  const size = (await stat(path).catch(() => null))?.size ?? 0;
  if (size <= maxBytes) return;
  const handle = await open(path, "r");
  const tail = Buffer.alloc(keepBytes);
  try { await handle.read(tail, 0, keepBytes, size - keepBytes); } finally { await handle.close(); }
  await truncate(path, 0);
  await writeFile(path, tail, { flag: "a" });
}
function frelyConfigDir(): string { return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "frely"); }
function frelyStateDir(): string { return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "frely"); }
function serviceConfigPath(): string { return join(frelyConfigDir(), "mcp-service.json"); }
function launchAgentPath(): string { return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`); }
export function systemdUnitPath(): string { return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", "frely-mcp.service"); }
async function writeServiceConfig(workspace?: string): Promise<void> {
  const path = serviceConfigPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, `${JSON.stringify({ version: 2, ...(workspace ? { workspace } : {}) }, null, 2)}\n`, { mode: 0o600 });
}
async function readServiceConfig(): Promise<{ workspace?: string } | null> {
  const raw = await readFile(serviceConfigPath(), "utf8").catch(() => null);
  if (!raw) return null;
  try { const value = JSON.parse(raw) as Record<string, unknown>; return value.version === 1 || value.version === 2 ? typeof value.workspace === "string" ? { workspace: value.workspace } : {} : null; }
  catch { return null; }
}
async function fileExists(path: string): Promise<boolean> { return readFile(path).then(() => true, () => false); }
async function writeDefinition(path: string, value: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, value, { mode: 0o600 });
}
export function launchAgentPlist(command: string[], stateDir: string): string {
  const argumentsXml = command.map((value) => `<string>${xml(value)}</string>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${LABEL}</string>\n<key>ProgramArguments</key><array>${argumentsXml}</array>\n<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(process.env.PATH || "/usr/local/bin:/usr/bin:/bin")}</string></dict>\n<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer><key>ExitTimeOut</key><integer>15</integer>\n<key>StandardOutPath</key><string>${xml(join(stateDir, "mcp.log"))}</string>\n<key>StandardErrorPath</key><string>${xml(join(stateDir, "mcp.log"))}</string>\n</dict></plist>\n`;
}
/** Existing installations can switch binaries without reinstalling their generated unit. */
export async function migrateRelayRestartPolicy(): Promise<void> {
  if (process.platform !== "linux" || !process.env.INVOCATION_ID || noService()) return;
  const path = systemdUnitPath();
  const unit = await readFile(path, "utf8");
  const marker = "Restart=always\nRestartSec=3\n";
  if (!unit.includes("Description=Frely Device Relay\n") || !unit.includes(marker)) return;
  if (unit.includes("RestartPreventExitStatus=")) {
    // The previous process may have updated the file and exited before daemon-reload.
    const { stdout } = await execFile("systemctl", ["--user", "show", "--property=NeedDaemonReload", "--value", "frely-mcp.service"]);
    if (stdout.trim() === "yes") await execFile("systemctl", ["--user", "daemon-reload"]);
    return;
  }
  const updated = unit.replace(marker, marker + `RestartPreventExitStatus=${SERVICE_AUTH_REQUIRED}\n`);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, updated, { flag: "wx", mode: 0o600 });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
  await execFile("systemctl", ["--user", "daemon-reload"]);
}
export function systemdUnit(command: string[]): string {
  const args = command.map(systemdQuote).join(" ");
  return `[Unit]\nDescription=Frely Device Relay\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=${args}\nRestart=always\nRestartSec=3\nRestartPreventExitStatus=${SERVICE_AUTH_REQUIRED}\nEnvironment=${systemdQuote(`PATH=${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`)}\n\n[Install]\nWantedBy=default.target\n`;
}
function xml(value: string): string {
  if (/[\x00-\x1f\x7f]/u.test(value)) throw new Error("Service arguments contain control characters.");
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;").replace(/'/gu, "&apos;");
}
function systemdQuote(value: string): string {
  if (/[\x00-\x1f\x7f]/u.test(value)) throw new Error("Service arguments contain control characters.");
  return '"' + value.replace(/%/gu, "%%").replace(/\$/gu, () => "$$").replace(/\\/gu, "\\\\").replace(/"/gu, '\\"') + '"';
}

/** Read our existing launch definition without rewriting environment, workspace or credentials. */
export async function serviceCommand(): Promise<string[] | null> {
  const path = process.platform === "darwin" ? launchAgentPath() : process.platform === "linux" ? systemdUnitPath() : null;
  return path ? parseServiceCommand(process.platform, await readFile(path, "utf8")) : null;
}

export function parseServiceCommand(platform: string, text: string): string[] | null {
  if (platform === "darwin") {
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(text)?.[1];
    if (!array) return null;
    return [...array.matchAll(/<string>([\s\S]*?)<\/string>/gu)].map((m) => m[1]!
      .replace(/&apos;/gu, "'").replace(/&quot;/gu, '\"').replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"));
  }
  if (platform === "linux") {
    const line = /^ExecStart=(.*)$/mu.exec(text)?.[1];
    if (!line || !/^(?:"(?:\\.|[^"\\])*"\s*)+$/u.test(line)) return null;
    return [...line.matchAll(/"((?:\\.|[^"\\])*)"/gu)].map((m) => m[1]!
      .replace(/\\(["\\])/gu, "$1").replace(/%%/gu, "%").replace(/\$\$/gu, "$"));
  }
  return null;
}
