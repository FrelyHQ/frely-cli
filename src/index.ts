#!/usr/bin/env node
import "./app-entered.js";
import { formatApprovalCode } from "./approval-code.js";
import { applyDataDir, activeDataDir } from "./data-dir.js";
import { update } from "./update/update.js";
import { upgradeManagedOcu } from "./computer/managed-upgrade.js";
import { cleanupDesktopHelper, runDesktopCommand } from "./desktop-removed.js";
import { isDefinitiveAuthorizationFailure, requireMcpAuthorization, inspectMcpMetadata, inspectMcpMetadataOrQuarantine, revokeMcpAuthorization, lockLinkOnServer, generateMcpKey, parseMcpDays, MCP_DEFAULT_DAYS } from "./mcp-authorization.js";
import { ensureDefaultWorkspace } from "./default-workspace.js";
import { chmod, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { sshProxyConnect } from "./runtime/ssh-proxy.js";
import { parseTunnelArguments, startTunnel, tunnelUsage } from "./runtime/tunnel.js";
import { runSandboxProxyCommand } from "./runtime/sandbox-proxy.js";
import { runLocalMcpCommand } from "./local-mcp-command.js";
import { upgradeStatus } from "./update/upgrade.js";
import { inspectInstallation as inspectInstall } from "./update/installation.js";
import { runWorkspaceCommand } from "./workspace-command.js";
import { McpLease } from "./runtime/mcp-lease.js";
import { join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { claimGiftAnonymously, currentInstance, inspectAuth, loginDevice, logout, normalizeRelayUrl, requireLogin, initEmailDeviceLogin, completeEmailDeviceLogin, savePendingEmailChallenge, readPendingEmailChallenge, deletePendingEmailChallenge, startOrResumeEmailLogin, waitEmailDeviceLogin, EmailLoginTimeout, localDeviceId, finishDeviceLogin, readConfig, resumeDeviceLogin, registerPrefilledDevicePairing, openVerificationUrl } from "./auth.js";
import { basicCredentialStore as credentialStore } from "./credential-basic.js";
import { doctor, formatDoctor } from "./diagnostics.js";
import { ensureDevice } from "./device/control.js";
import { createLocalProviderToken, loadOrCreateDeviceIdentity } from "./device/identity.js";
import { serveDeviceRelay } from "./device/relay-client.js";
import { acquireRelayInstanceLock } from "./device/instance-lock.js";
import { IS_STANDALONE } from "./cli-launch.js";
import { createHash } from "node:crypto";
import { otherInstallNotes, otherInstalls } from "./other-installs.js";
import { startStdioMcp } from "./runtime/mcp.js";
import { adoptMcpService, migrateRelayRestartPolicy, SERVICE_AUTH_REQUIRED, installDeviceRelayService, serviceStatus, wakeInstalledService, trimServiceLog, startMcpService, stopMcpService, uninstallMcpService } from "./service.js";
import { createLocalModelsHub } from "./provider/local-models.js";
import { createPortShareHub } from "./share/port-share.js";
import { createBrowserTakeoverHub } from "./device/browser-takeover-hub.js";
import { takeoverAvailable } from "./device/ego-takeover-session.js";
import { shareLocalProvider } from "./provider/share.js";
import { askTerminal, confirmLanEndpoint, registerLocalOnlyProvider, removeLocalOnlyProvider, setProviderKey, type RegisterIo } from "./provider/register.js";
import { DEFAULT_LOCAL_MODEL_URLS, probeLocalEndpoints } from "./provider/local.js";
import { folderShareUsage, parseFolderShareArguments, parseShareArguments, probeLoopback, probeTcp, runShareCommand, shareUsage, spawnFrpcProcess } from "./share/run.js";
import { runServiceCommand, serviceUsage, superviseServices } from "./share/service-run.js";
import { runBackgroundShare, supervisePageShares } from "./share/page-share.js";
import { runModelCommand } from "./model-endpoint/command.js";
import { superviseModelEndpoints } from "./model-endpoint/serve.js";
import { gatewayOrigin } from "./agent/local/confine.js";
import { accountShareControl } from "./share/control.js";
import { requestOwnerHttpPreview } from "./share/owner-http-preview-request.js";
import { accountServiceControl } from "./share/service-control.js";
import { ensureFrpc } from "./share/frpc.js";
import { listLocalServices } from "./share/service-state.js";
import { listLocalProviders } from "./provider/state.js";
import { API_USAGE, logoutCloud, runApi } from "./cloud.js";
import { SERVICE_STUCK_EXIT_CODE } from "./device/stuck-watchdog.js";
import { controllerArguments, isAccountToolName, runControllerCommand } from "./controller/commands.js";
import { ControllerError } from "./controller/client.js";
import { runAgentCommand } from "./agents/command.js";
import { agentDoctor, formatAgentDoctor } from "./agents/doctor.js";
import { runTaskCommand, shareTaskCommand } from "./task/command.js";
import { runRecordCommand } from "./runs-command.js";
import { installAt, installsOfItem, removeInstalls } from "./skill/item-remove.js";
import { findManagedSkillByInstallName } from "./skill/managed.js";
import type { InstallRecord } from "./skill/registry.js";
import { taskWorkerMain } from "./task/worker.js";
import { superviseTasks } from "./task/scheduler.js";
import { localTasksReport } from "./task/report.js";
import { listTaskShares } from "./task/share-store.js";
import { superviseTaskShares, unshareTask } from "./task/share.js";
import { runOutcome, startRun, workerMain } from "./agent/run.js";
import { isRunId } from "./agent/run-store.js";
import { DEFAULT_READ_LIMITS, defaultReadRoot } from "./agent/workspace-read.js";
import { PiNodeSupervisor, piNodeEnabled } from "./agent/pi-node-supervisor.js";
import { readAppInstall } from "./agent/app-install.js";
import { appInstallStatus, installApp, openApp, uninstallApp, updateApp } from "./app-manager.js";
import { detectSandboxBackend } from "./runtime/sandbox.js";
import { LocalMcpHub, loadManualEntries } from "./runtime/local-mcp.js";
import { fitLocalSkillCapabilities, LocalSkillHub } from "./runtime/local-skill.js";
import { reportedWorkspaceInfo } from "./runtime/workspace-registry.js";
import { VERSION } from "./version.js";
import { runVaultCommand } from "./vault/command.js";
import { agentHelpView, cliUsage, helpHint, linkUsage, resolveMenu, subcommandUsage } from "./agent-help.js";
import { grantInactive, mcpStartLogin, normalizeLinkArgs, startMcp } from "./mcp-command.js";
import { remoteLocked, remoteState, setLinkOnPending, setRemoteLock } from "./remote-lock.js";
import { watchLinkClaim } from "./link-claim.js";
import { getKeyBudget, KeyBudgetError, publicKeyBudgetError } from "./key-budget.js";
import { runNetwork, publicNetworkError } from "./network.js";
import { runComputerCommand } from "./computer/command.js";
import { runMacComputerDoctor } from "./computer/mac-doctor.js";
import { runLockedUseCommand } from "./computer/locked-use.js";
import { runComputerMcpServer } from "./computer/server.js";
import { agentManifestUrl, installSkillAdapter, publicSkillAccessError, removeSkillAdapter, resolveAgentTarget, SkillAccessError, skillAdapterStatus } from "./skill/access.js";
import { SKILL_HOSTS, type SkillHost, type SkillScope } from "./skill/managed.js";
import { CloudItemError, CloudToolError, installCloudItem, parseItemRef, PreflightNotReadyError, trustCloudItem } from "./skill/cloud-item.js";
import { formatPreflight, preflightAllowsInstall, runSkillPreflight } from "./skill/preflight.js";
import type { SkillCapabilityManifest } from "./skill/manifest-expansion.js";
import { installGithubItem, parseGithubRef, resolveGithubCommit, type GithubRef } from "./skill/github-item.js";
import { NamespaceNotFoundError, parseInstallSource, probeFrelyPublic, probeGithubUser, resolveInstallNamespace } from "./skill/namespace.js";
import { checkItemUpdates, updateCloudItem, updateGithubItem } from "./skill/item-update.js";
import { requiredSyncNotice, syncRequiredSkills } from "./skill/required-sync.js";
import { parseSkillSubscriptions, subscriptionSyncNotice, syncSkillSubscriptions } from "./skill/subscription-sync.js";
import { confirmSkillSubscription, readSkillSubscriptions, SUBSCRIPTION_REASONS } from "./skill/subscription-state.js";
import { readConfigSyncState, setConfigSyncSettings, syncSkillConfigs } from "./skill/config-sync.js";
import {
  disableSkillSync, enableSkillSync, installAllSkillSync, pushSkillSync, readSkillSyncGlobal,
  readSkillSyncStates, setSkillSyncPaused, skillSyncNotice, skillSyncStatusLines,
} from "./skill/skill-sync.js";
import { storedDevice } from "./device/control.js";
import { hostname } from "node:os";
import { requiredStatusOf } from "./skill/required-state.js";
import { publishSkillFolder } from "./skill/publish.js";
import { linkSyncNotice, syncAgentLinks } from "./skill/link-sync.js";
import { runSealedScript } from "./skill/sealed-run.js";
import { installEntrySkill, ensureEntrySkill } from "./skill/entry.js";
import { isLinkAgent, LINK_AGENTS, linkLines } from "./skill/agent-links.js";
import { redeemGift } from "./skill/gift.js";
import {
  claimInstallIntent, formatIntentClaim, formatIntentError, formatVersionNotOwned, intentAction,
  intentFailureReason, reportInstallIntent, resolveIntentCode, versionLineOf, waitForIntentPayment,
  type IntentClaim,
} from "./skill/install-intent.js";
import { callRemoteTool, connectRemoteMcp, installRemoteMcpSkill, isNotASkill, listRemoteTools, mcpClientConfig, parseMcpName, RemoteMcpError } from "./skill/remote-mcp.js";
import { callCloudTool, callCloudToolAwaiting } from "./cloud.js";
import { runCloudTaskCommand } from "./cloud-task-command.js";
import { runRemindersCommand } from "./reminders/command.js";
import { superviseReminders } from "./reminders/sync.js";
import { registerEmail } from "./skill/registration.js";
import { claimInstall, ItemNotFoundError, resolveItem, type ResolvedItem } from "./skill/resolve.js";
import { ApprovalRequiredError, type Approval } from "./skill/cloud-item.js";
import { createInterface } from "node:readline/promises";
import { configSetupJson, runConfigWizard } from "./wizard-cli.js";
import { formatConfigSetup } from "./skill/config-wizard.js";
import { runUninstall } from "./uninstall.js";



/** An install intent whose device-side install is running; the top-level catch reports its failure to the server. */
let pendingIntent: { readonly code: string } | null = null;

const ITEM_PUBLISH_USAGE = "Usage: frely item publish <folder> [--slug <slug>] [--premium <path>]... [--manifest <file>] [--json]";
const ITEM_INSTALL_USAGE = "Usage: frely item install [<username/name[@version]|github:<owner>/<repo>[/<path>][@<ref>]|github.com/<owner>/<repo>|frely.cloud/@<username>/<name>>] [--host chatgpt|pi|codex|claude-code|workbuddy|codebuddy|generic] [--scope global|project] [--dir <path>] [--gift <code>] [--intent <code>] [--email <address>] [--code <digits>] [--no-wait] [--no-browser] [--replace] [--confirm-requirements] [--config-scope global|project|skip] [--api-key-stdin] [--json]";

/**
 * Where to ask for the current entry Skill text. A relay that cannot be read from the local config, or a configured address that is not
 * allowed, answers undefined: the entry Skill then keeps the copy this CLI ships with instead of failing the install.
 */
async function entrySkillRelayUrl(): Promise<string | undefined> {
  const auth = await inspectAuth().catch(() => null);
  try { return normalizeRelayUrl(auth?.relayUrl); } catch { return undefined; }
}

/** Installs a published Agent as a local trigger Skill, from `username/name[@version]` (or the distribution id older scripts use). */
async function installAgent(target: string, args: string[], resolved: { manifest?: unknown; extra?: Record<string, unknown>; accountLine?: string } = {}): Promise<void> {
  const host = skillHost(option(args, "--host") ?? "generic");
  const scope = skillScope(option(args, "--scope") ?? "global");
  const apiKey = args.includes("--api-key-stdin") ? await readStdinSecret(8192) : undefined;
  const relayUrl = normalizeRelayUrl((await inspectAuth().catch(() => null))?.relayUrl);
  const projectDir = option(args, "--dir");
  const value = await installSkillAdapter({ manifestUrl: agentManifestUrl(target, relayUrl), ...(resolved.manifest === undefined ? {} : { manifest: resolved.manifest }), host, scope, ...(projectDir ? { cwd: resolve(projectDir) } : {}), ...(apiKey ? { apiKey } : {}) });
  const entry = await ensureEntrySkill({ host, scope, ...(projectDir ? { dir: projectDir } : {}), relayUrl });
  if (args.includes("--json")) stdout.write(`${JSON.stringify({ ...value, ...resolved.extra, ...(entry ? { entrySkill: entry.path } : {}) })}\n`);
  else stdout.write(`${resolved.accountLine ?? ""}Agent: ${value.name}\nSkill: ${value.skillPath}\n${linkLines(value.links)}Auth: ${value.authMode}\nState: ${value.state}\n${value.hostAction ? `Host action: ${value.hostAction}\n` : ""}${entry ? `Frely Skill: ${entry.path}\n` : ""}`);
}

/**
 * After a login the computer is `null`: not controlled. A standby background service keeps it connected to Frely (the same connection and
 * heartbeat a controlled computer uses) so the owner can turn remote control on from the web after two-step verification; it serves no tools
 * until then. Skipped while the local lock is set (`frely link off`), without a service manager, or with FRELY_NO_SERVICE=1.
 */
async function installStandbyService(): Promise<void> {
  if (process.env.FRELY_NO_SERVICE === "1" || (await remoteLocked())) return;
  try {
    // An installed service may be stopped or waiting with the old login: a new login must not leave it offline.
    if ((await serviceStatus()).installed) { await wakeInstalledService(); return; }
    await installDeviceRelayService(undefined, { standby: true });
  } catch (error) {
    process.stderr.write(`Could not start the standby service (${error instanceof Error ? error.message : String(error)}). Remote control stays off; run frely link on to enable it on this computer.\n`);
  }
}

function providerIo(): RegisterIo {
  return { err: (text) => { process.stderr.write(text); }, interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY) };
}

/** Commands that run often or inside other tools, where even a quick check of the agent folders is not worth it. */
function skipsLinkSync(args: readonly string[]): boolean {
  const [command, sub] = args;
  if (command === undefined || ["ssh-proxy", "acp-run", "--version", "-v", "help", "--help", "-h"].includes(command)) return true;
  if (command === "mcp" && (sub === "stdio" || sub === "serve")) return true;
  if ((command === "self" && ["uninstall", "sync-computer-runtime"].includes(sub ?? "")) || (command === "link" && (sub === "proxy" || sub === "tunnel")) || (command === "item" && sub === "run")) return true;
  return command === "agent" && sub === "setup";
}

/** Links Skills into agents installed since the last pass. Installs and updates always rescan; other commands only when an agent folder appeared or went. Never fails the command. */
async function autoSyncAgentLinks(args: readonly string[]): Promise<void> {
  if (skipsLinkSync(args)) return;
  const full = (args[0] === "item" && (args[1] === "install" || args[1] === "update")) || (args[0] === "agent" && args[1] === "setup");
  const result = await syncAgentLinks({ mode: full ? "full" : "check" }).catch(() => null);
  if (result === null || result.added.length === 0 || args.includes("--json")) return;
  process.stderr.write(linkSyncNotice(result));
}

/** How long the device relay service waits for its subsystems to stop before it exits anyway. */
const RELAY_SHUTDOWN_LIMIT_MS = 10_000;

async function main(): Promise<void> {
  const rawArgs = applyDataDir(process.argv.slice(2));
  // Menu/help layer first: listing options or parameters never runs a
  // command, syncs Skills, or touches credentials. See cli-menu-design.
  const menuResolution = resolveMenu(rawArgs);
  if (menuResolution !== undefined) {
    if (menuResolution.stderr === true) process.stderr.write(menuResolution.text);
    else stdout.write(menuResolution.text);
    process.exitCode = menuResolution.exitCode;
    return;
  }
  const args = normalizeLinkArgs(rawArgs);
  const command = args[0];
  await autoSyncAgentLinks(args);
  if (command === "self") {
    if (args[1] === "sync-computer-runtime" && args.length === 2) {
      const outcome = await upgradeManagedOcu().catch(() => "skipped");
      await cleanupDesktopHelper().catch(() => undefined);
      stdout.write(outcome + "\n");
      return;
    }
    if (args[1] === "update") {
      if (args.length !== 2) throw new Error("Usage: frely self update. Version checks are available in frely doctor.");
      const result = await update((message) => process.stderr.write(message));
      stdout.write(result.message + "\n");
      return;
    }
    if (args[1] === "uninstall") {
      const interactive = Boolean(stdin.isTTY && stdout.isTTY);
      const prompt = interactive ? async (question: string) => {
        const rl = createInterface({ input: stdin, output: stdout });
        try { return await rl.question(question); } finally { rl.close(); }
      } : undefined;
      process.exitCode = await runUninstall(args.slice(2), { write: (text) => { stdout.write(text); }, interactive, ...(prompt ? { prompt } : {}) });
      return;
    }
    stdout.write(subcommandUsage("self"));
    process.exitCode = args[1] === undefined || args[1] === "help" || args[1] === "--help" ? 0 : 2;
    return;
  }
  if (command === "link" && args[1] === "help") { stdout.write(linkUsage()); return; }
  // Internal: ssh's ProxyCommand inside the macOS command sandbox (see sshProxyPrefix in runtime/sandbox.ts). Not listed in help.
  if (command === "ssh-proxy") {
    const port = Number(args[2]);
    const proxyUrl = process.env.HTTP_PROXY ?? process.env.http_proxy;
    if (args.length !== 3 || !args[1] || !Number.isInteger(port) || port < 1 || port > 65535 || !proxyUrl) throw new Error("Usage: frely ssh-proxy <host> <port> (HTTP_PROXY must name the proxy).");
    await sshProxyConnect({ proxyUrl, host: args[1], port, input: process.stdin, output: process.stdout });
    process.exit(0);
  }
  // Internal: the ACP client of an agent task (started by the task runner inside the sandbox, not listed in help). Prompt on stdin;
  // prints one JSON line {answer, sessionId}; exit 4 when the agent asks to sign in.
  if (command === "acp-run") {
    const split = args.indexOf("--");
    const launch = split < 0 ? "" : args.slice(split + 1).join(" ");
    if (launch === "") throw new Error("Usage: frely acp-run [--resume <session>] -- <agent command> (prompt on stdin).");
    const resumeAt = args.indexOf("--resume");
    const resume = resumeAt >= 0 && resumeAt < split ? args[resumeAt + 1] : undefined;
    const { runAcpCommand, AcpError } = await import("./agents/acp-run.js");
    const { ACP_AUTH_EXIT } = await import("./agents/launch.js");
    const prompt = await (async () => { const chunks: Buffer[] = []; for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk)); return Buffer.concat(chunks).toString("utf8"); })();
    try {
      const turn = await runAcpCommand(launch, { cwd: process.cwd(), prompt, ...(resume === undefined ? {} : { resume }) });
      stdout.write(`${JSON.stringify({ answer: turn.answer, sessionId: turn.sessionId })}\n`);
      process.exit(0);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(error instanceof AcpError && error.kind === "auth" ? ACP_AUTH_EXIT : 1);
    }
  }
  // Run inside the command sandbox: a loopback port that forwards to host:port through the sandbox proxy, for clients that need a raw TCP connection.
  if (command === "link" && args[1] === "tunnel") {
    if (args.length < 3) throw new Error(tunnelUsage());
    const proxyUrl = process.env.HTTP_PROXY ?? process.env.http_proxy;
    if (!proxyUrl) throw new Error("frely link tunnel must run inside the Frely command sandbox: HTTP_PROXY does not name the sandbox proxy here.");
    const { host, port, localPort } = parseTunnelArguments(args.slice(2));
    // One failed connection must never take the tunnel down: log a line and keep serving.
    const survive = (error: unknown) => { process.stderr.write(`frely link tunnel: ${error instanceof Error ? error.message : String(error)}\n`); };
    process.on("uncaughtException", survive);
    process.on("unhandledRejection", survive);
    const { address } = await startTunnel({ proxyUrl, host, port, localPort, onError: (error) => process.stderr.write(`frely link tunnel: ${error.message}\n`) });
    stdout.write(`Tunnel listening on ${address} -> ${host}:${port}. Connect your client to ${address}; stop with Ctrl+C or by killing this process.\n`);
    await new Promise<never>(() => undefined);
  }
  if (command === "link" && args[1] === "proxy") {
    // The sandbox reads the proxy once, when the background service starts: restart a running one so the change applies now.
    if (await runSandboxProxyCommand(args.slice(2), (text) => { stdout.write(text); })) {
      if ((await serviceStatus()).active) { await installDeviceRelayService(); stdout.write("Background service restarted to use it.\n"); }
      else stdout.write("It applies the next time the background service starts.\n");
    }
    return;
  }
  if (command === "--version" || command === "-v") {
    stdout.write(`${VERSION}\n`);
    return;
  }
  if ((command === "help" || command === "--help") && args.includes("--agent")) {
    const name = args.slice(1).find((arg) => !arg.startsWith("-"));
    const result = agentHelpView({ summary: args.includes("--summary"), all: args.includes("--all"), ...(name === undefined ? {} : { name }) });
    stdout.write(JSON.stringify(result.value, null, args.includes("--json") ? undefined : 2) + "\n");
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (!command || command === "help" || command === "--help" || command === "-h") return usage();

  if (command === "device" || command === "file") {
    const controllerArgs = controllerArguments(command, args.slice(1));
    if (controllerArgs === undefined) { stdout.write(subcommandUsage(command)); return; }
    process.exitCode = await runControllerCommand(controllerArgs, { out: (text) => { stdout.write(text); }, err: (text) => { process.stderr.write(text); } });
    return;
  }

  if (command === "api") {
    if (args[1] === undefined) { stdout.write(API_USAGE); return; }
    // An account operation is named group.action; any other name is a tool of FrelyMCP itself (browser, web_fetch, store, ...).
    if (args[1] === "call" && args[2] !== undefined && !isAccountToolName(args[2])) {
      process.exitCode = await runControllerCommand(["call", ...args.slice(2)], { out: (text) => { stdout.write(text); }, err: (text) => { process.stderr.write(text); } });
      return;
    }
    const result = await runApi(args);
    if (args[1] === "list" && !args.includes("--group")) {
      const json = args.includes("--json");
      const parts: string[] = [];
      const code = await runControllerCommand(["tools", ...(json ? ["--json"] : [])], { out: (text) => { parts.push(text); }, err: (text) => { process.stderr.write(text); } });
      const tools = code === 0 ? parts.join("") : "";
      if (json) stdout.write(JSON.stringify({ account: result.value, tools: tools ? JSON.parse(tools) as unknown : null }, null, 2) + "\n");
      else stdout.write(`FrelyMCP tools (frely api call <tool> --json '<object>'):\n${tools || "  Not available: this computer is not connected to FrelyMCP.\n"}\nAccount operations (frely api call <group.action>):\n${result.text ?? ""}`);
    } else stdout.write(result.text ?? JSON.stringify(result.value, null, 2) + "\n");
    if (result.failed) process.exitCode = 2;
    return;
  }

  if (command === "vault") {
    if (args[1] === undefined) { stdout.write(subcommandUsage("vault")); return; }
    process.exitCode = await runVaultCommand(args.slice(1), { out: (text) => { stdout.write(text); } });
    return;
  }

  if (command === "network") {
    const value = await runNetwork(args);
    if (args.includes("--json")) stdout.write(`${JSON.stringify(value)}\n`);
    else stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    return;
  }

  if (command === "model") {
    process.exitCode = await runModelCommand(args.slice(1), {
      out: (text) => { stdout.write(text); },
      call: (name, input) => callCloudToolAwaiting(name, input),
      origin: async () => gatewayOrigin(await currentInstance()),
      ensureDaemon: async () => { if (!(await serviceStatus()).active) await installDeviceRelayService(); },
      portInUse: probeLoopback,
      daemonActive: async () => (await serviceStatus()).active,
    });
    return;
  }

  if (command === "agent") {
    process.exitCode = await runAgentCommand(args.slice(1), {
      out: (text) => { stdout.write(text); }, err: (text) => { process.stderr.write(text); }, interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY), readSecret: () => readStdinSecret(8192),
    }, { key: async () => ({ out: (text: string) => { stdout.write(text); }, call: (name, input) => callCloudToolAwaiting(name, input), instance: await currentInstance() }) });
    return;
  }

  if (command === "task") {
    const taskIo = { out: (text: string) => { stdout.write(text); }, err: (text: string) => { process.stderr.write(text); }, interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY) };
    // Device task definitions and their runs live under `task local`; every other `task` command is the cloud plan.
    if (args[1] === "local") {
      if (args[2] === "__worker") {
        const runId = args[3];
        if (!runId) throw new Error("Internal command.");
        await taskWorkerMain(runId);
        return;
      }
      if (args[2] === undefined) { stdout.write(subcommandUsage("task.local")); return; }
      process.exitCode = await runTaskCommand(args.slice(2), taskIo);
      return;
    }
    if (args[1] === "reminders") { process.exitCode = await runRemindersCommand(args.slice(2), { out: (text) => { stdout.write(text); }, call: callCloudTool }); return; }
    if (args[1] === undefined) { stdout.write(subcommandUsage("task")); return; }
    process.exitCode = await runCloudTaskCommand(args.slice(1), { out: (text) => { stdout.write(text); }, call: callCloudTool });
    return;
  }

  if (command === "result") {
    const io = { out: (text: string) => { stdout.write(text); }, err: (text: string) => { process.stderr.write(text); }, interactive: false };
    if (args[1] === "list") process.exitCode = await runRecordCommand("runs", args.slice(2), io);
    else if (args[1] === "cancel") process.exitCode = await runRecordCommand("cancel", args.slice(2), io);
    else process.exitCode = await runRecordCommand("result", args.slice(1), io);
    return;
  }

  if (command === "item") {
    const action = args[1];
    // `item call <name>` without a tool sends a request to the item (an Agent, or the cloud part of a Skill) and waits for the answer;
    // with a tool it calls that MCP tool (below). Its runs are read with `frely result list|result|cancel`, shared with task runs.
    if (action === "call" && (args[3] === undefined || args[3].startsWith("-"))) {
      const target = args[2];
      if (!target || target.startsWith("-")) throw new Error(RUN_USAGE);
      const distributionId = await resolveAgentTarget(target, normalizeRelayUrl((await inspectAuth().catch(() => null))?.relayUrl), undefined, undefined,
        async (name) => { const found = await resolveItem(name, callCloudTool).catch((error: unknown) => { if (error instanceof ItemNotFoundError) return null; throw error; }); return found?.kind === "agent" ? found.id : null; });
      const task = args.includes("--input-stdin") ? await readStdinText(128 * 1024) : option(args, "--input");
      if (!task) throw new Error("Agent input is required. Use --input or --input-stdin.");
      const read = await readOptions(args);
      // The call runs in a detached worker so a cut-off command does not lose it; this process only waits and prints.
      const onInterrupt = () => { process.stderr.write("Interrupted. The run keeps going; fetch it with `frely result --last --wait`.\n"); process.exit(130); };
      process.once("SIGINT", onInterrupt);
      const progressSummary = args.includes("--no-progress-summary") ? false : args.includes("--progress-summary") ? true : undefined;
      const finished = await startRun({ distributionId, task, ...(read === undefined ? {} : { read }), ...(progressSummary === undefined ? {} : { progressSummary }) });
      process.off("SIGINT", onInterrupt);
      const value = runOutcome(finished);
      if (args.includes("--json")) stdout.write(`${JSON.stringify(value)}\n`);
      else {
        stdout.write(`${value.text as string}\n`);
        if (read !== undefined) process.stderr.write(`Read ${(finished.filesRead).length} file(s), ${finished.rounds.length} round(s), ${finished.usage.total_tokens} tokens. Run ${finished.runId}.\n`);
      }
      return;
    }
    // An installed Skill, Prompt or remote MCP folder (by folder, or by name through the account); null means "not that kind": treat it as an Agent.
    const installedFoldersOf = async (target: string): Promise<InstallRecord[] | null> => {
      const atFolder = await installAt(target);
      if (atFolder) return [atFolder];
      const githubRef = parseGithubRef(target);
      if (githubRef !== null) return installsOfItem(`github:${githubRef.login.toLowerCase()}/${githubRef.repo.toLowerCase()}${githubRef.path ? `/${githubRef.path}` : ""}`);
      // A folder on disk that Frely did not install is "not installed": no account lookup (a path is not an item name), so skills can ask offline.
      if (await stat(target).then((info) => info.isDirectory(), () => false)) return [];
      if (/^creator_distribution_[a-f0-9]{24}$/u.test(target) || await findManagedSkillByInstallName(target).catch(() => null)) return null;
      const found = await resolveItem(target, callCloudTool).catch((error: unknown) => { if (error instanceof ItemNotFoundError) return null; throw error; });
      if (found === null || found.kind === "agent") return null;
      return installsOfItem(found.id);
    };
    if (action === "status") {
      const json = args.includes("--json");
      if (args.includes("--api-key-stdin")) {
        const relayUrl = option(args, "--relay");
        const budget = await getKeyBudget({ apiKey: await readStdinSecret(8192), ...(relayUrl === undefined ? {} : { relayUrl }) });
        stdout.write(JSON.stringify({ ok: true, budget }, null, json ? undefined : 2) + "\n");
        return;
      }
      const target = args[2];
      if (!target || target.startsWith("-")) throw new KeyBudgetError("input_invalid", "Usage: frely item status (<username/name>|<folder>|--api-key-stdin [--relay <url>]) [--json]");
      const folders = await installedFoldersOf(target);
      if (folders !== null) {
        const required = await requiredStatusOf(target, folders.map((record) => record.itemId));
        const preflights = await Promise.all(folders.map(async (record) => record.capabilityManifest === undefined ? null : runSkillPreflight(record.capabilityManifest)));
        const value = { kind: "item", installed: folders.length > 0, folders: folders.map((record, index) => ({ path: record.path, kind: record.kind, version: record.itemVersion ?? null, ...(record.itemSemver ? { semver: record.itemSemver, line: versionLineOf(record.itemSemver) } : {}), ...(preflights[index] ? { preflight: preflights[index] } : {}) })), ...(required ? { requiredBy: required } : {}) };
        const requiredLine = required ? `Required by team ${required.teams.join(", ")} (v${required.version}${required.pinned ? ", locked" : ""}). ${required.reason}\n` : "";
        const preflightLines = preflights.flatMap((preflight) => preflight && preflight.state !== "ready" ? [`${formatPreflight(preflight)}\n`] : []).join("");
        if (json) stdout.write(`${JSON.stringify(value)}\n`);
        else stdout.write((folders.length === 0 ? "Not installed.\n" : folders.map((record) => `${record.kind}  v${record.itemVersion ?? "?"}${record.itemSemver ? ` (${record.itemSemver}, line ${versionLineOf(record.itemSemver) ?? "?"})` : ""}  ${record.path}\n`).join("")) + requiredLine + preflightLines);
        return;
      }
      const distributionId = await resolveAgentTarget(target, normalizeRelayUrl((await inspectAuth().catch(() => null))?.relayUrl));
      const status = await skillAdapterStatus(distributionId);
      let budget: Record<string, unknown> | undefined;
      if (status.installed && status.authMode === "api-key") {
        budget = await getKeyBudget({ distributionId }).then((value) => ({ ...value }), (error: unknown) => ({ error: publicKeyBudgetError(error).error }));
      }
      const value = { ...status, ...(budget ? { budget } : {}) };
      if (json) stdout.write(`${JSON.stringify(value)}\n`);
      else if (!status.installed) stdout.write("Agent is not installed.\n");
      else stdout.write(`Agent: ${status.name}\nState: ${status.state}\nAuth: ${status.authMode}\nSkill: ${status.skillPath}\n${budget ? `Budget: ${JSON.stringify(budget, null, 2)}\n` : ""}`);
      return;
    }
    if (action === "recheck") {
      const json = args.includes("--json");
      const target = args[2];
      if (!target || target.startsWith("-")) throw new Error("Usage: frely item recheck <username/name|folder> [--confirm-requirements] [--json]");
      // A folder rechecks against the manifest accepted at install (offline); a name asks the account what the
      // current version declares, so it also works before installing.
      const atFolder = await installAt(target);
      let manifest: SkillCapabilityManifest | undefined;
      let installRef: string | undefined;
      if (atFolder) manifest = atFolder.capabilityManifest;
      else {
        const found = await resolveItem(target, callCloudTool);
        if (found === null || found.kind !== "skill") throw new Error(`${target} is not a Skill with declared requirements to recheck.`);
        manifest = (found.manifest ?? null) as SkillCapabilityManifest;
        installRef = target;
      }
      if (manifest === undefined) {
        const value = { ok: true, state: "unknown", detail: "No capability manifest was recorded for this folder (installed by an older CLI, or the version declares none). Update or reinstall it to record one." };
        stdout.write(json ? `${JSON.stringify(value)}\n` : `${value.detail}\n`);
        return;
      }
      const preflight = await runSkillPreflight(manifest);
      const confirmed = args.includes("--confirm-requirements");
      const ready = preflightAllowsInstall(preflight, confirmed);
      if (json) stdout.write(`${JSON.stringify({ ok: ready, preflight })}\n`);
      else stdout.write(`${formatPreflight(preflight, { ...(installRef ? { installRef } : {}) })}\n${ready && preflight.state !== "ready" ? "With the confirm items checked by you, this computer can install it (--confirm-requirements).\n" : ""}`);
      if (!ready) process.exitCode = 1;
      return;
    }
    if (action === "remove") {
      const target = args[2];
      if (!target || target.startsWith("-")) throw new Error("Usage: frely item remove <username/name>|<folder> [--json]");
      const folders = await installedFoldersOf(target);
      if (folders !== null) {
        const removed = await removeInstalls(folders);
        if (args.includes("--json")) stdout.write(`${JSON.stringify({ ok: true, removed })}\n`);
        else stdout.write(removed.length === 0 ? "Not installed.\n" : removed.map((folder) => folder.state === "removed" ? `Removed ${folder.path}\n` : `Kept ${folder.path}: it was edited after install. Frely forgot it and removed its links; delete the folder yourself if you no longer need it.\n`).join(""));
        return;
      }
      const distributionId = await resolveAgentTarget(target, normalizeRelayUrl((await inspectAuth().catch(() => null))?.relayUrl));
      const value = await removeSkillAdapter(distributionId);
      if (args.includes("--json")) stdout.write(`${JSON.stringify(value)}\n`);
      else stdout.write(value.removed ? "Agent removed.\n" : "Not installed.\n");
      return;
    }
    if (action === "__worker") {
      const runId = args[2];
      if (!runId || !isRunId(runId)) throw new Error("Internal command.");
      await workerMain(runId);
      return;
    }
  }

  if (command === "item") {
    if (args[1] === "trust") {
      const folder = args[2];
      if (!folder || folder.startsWith("-")) throw new Error("Usage: frely item trust <folder> [--check]");
      const check = args.includes("--check");
      const result = await trustCloudItem(folder, { check });
      stdout.write(`${result.trusted ? "trusted" : "not reviewed"}\n`);
      if (check && !result.trusted) process.exitCode = 1;
      return;
    }
    if (args[1] === "run") {
      const target = args[2];
      if (!target) throw new Error("Usage: frely item run <script> [args...]");
      process.exitCode = await runSealedScript({ target, args: args.slice(3), call: callCloudTool });
      return;
    }
    if (args[1] === "publish") {
      const folder = args[2];
      if (!folder || folder.startsWith("-")) throw new Error(ITEM_PUBLISH_USAGE);
      const premium: string[] = [];
      let slug: string | undefined;
      let manifestFile: string | undefined;
      for (let i = 3; i < args.length; i++) {
        const arg = args[i]!;
        if (arg === "--json") continue;
        const value = args[i + 1];
        if ((arg !== "--slug" && arg !== "--premium" && arg !== "--manifest") || value === undefined || value.startsWith("--")) throw new Error(`Unknown or incomplete option ${arg} for frely item publish.\n${ITEM_PUBLISH_USAGE}`);
        if (arg === "--slug") slug = value; else if (arg === "--manifest") manifestFile = value; else premium.push(value);
        i++;
      }
      let manifest: Record<string, unknown> | undefined;
      if (manifestFile !== undefined) {
        let parsed: unknown;
        try { parsed = JSON.parse(await readInputFile(manifestFile)); } catch { throw new Error(`--manifest ${manifestFile} must be a JSON file holding the capability manifest object (requires/permissions).`); }
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`--manifest ${manifestFile} must hold a JSON object (the capability manifest: requires/permissions).`);
        manifest = parsed as Record<string, unknown>;
      }
      const value = await publishSkillFolder({ folder, ...(slug === undefined ? {} : { slug }), premium, ...(manifest === undefined ? {} : { manifest }), call: callCloudTool });
      if (args.includes("--json")) { stdout.write(`${JSON.stringify({ ok: true, ...value, install: `frely item install ${value.installName}` })}\n`); return; }
      stdout.write(`${value.unchanged ? `Unchanged: ${value.installName} stays at v${value.version}` : `${value.created ? "Published" : "Published new version of"} ${value.installName} (v${value.version})`}, ${value.fileCount} file${value.fileCount === 1 ? "" : "s"}${value.hasScripts ? ", contains scripts" : ""}.\nInstall: frely item install ${value.installName}\n`);
      for (const notice of value.notices) stdout.write(`${notice}\n`);
      return;
    }
    if (args[1] === "update") {
      const folder = args[2] && !args[2].startsWith("-") ? args[2] : undefined;
      if (folder === undefined) {
        // Skills a Team requires are installed and brought to the version it wants here too (the background service does it every 10 minutes); other items are only listed.
        const required = await syncRequiredSkills({ call: callCloudTool }).catch(() => null);
        if (required !== null) process.stderr.write(requiredSyncNotice(required));
        const subscribed = await syncSkillSubscriptions({ call: callCloudTool }).catch(() => null);
        if (subscribed !== null) process.stderr.write(subscriptionSyncNotice(subscribed));
        const statuses = await checkItemUpdates({ call: callCloudTool });
        if (args.includes("--json")) { stdout.write(`${JSON.stringify(statuses)}\n`); return; }
        if (statuses.length === 0) { stdout.write("No marketplace items installed.\n"); return; }
        for (const status of statuses) {
          const semverNote = status.installedSemver && status.latestSemver
            ? versionLineOf(status.installedSemver) === versionLineOf(status.latestSemver)
              ? ` (${status.installedSemver} -> ${status.latestSemver}, a patch inside line ${versionLineOf(status.latestSemver)}, free with your line)`
              : ` (${status.installedSemver} -> ${status.latestSemver}, a new version line ${versionLineOf(status.latestSemver)}; updating needs that line, a paid upgrade if you do not own it)`
            : status.latestSemver ? ` (${status.latestSemver})` : "";
          const line = status.state === "available" ? `v${status.installed} installed, v${status.latest} available${semverNote}. To update: frely item update ${status.path}`
            : status.state === "unknown" ? `installed version unknown, v${status.latest} is current${semverNote}. To refresh: frely item update ${status.path}` : `up to date (v${status.latest}${status.latestSemver ? `, ${status.latestSemver}` : ""})`;
          stdout.write(`${status.path}: ${line}\n`);
        }
        return;
      }
      const existing = await installAt(folder).catch(() => null);
      if (existing?.source?.type === "github") {
        const value = await updateGithubItem({ folder });
        if (args.includes("--json")) { stdout.write(`${JSON.stringify(value)}\n`); return; }
        stdout.write(value.commit === value.previousCommit
          ? `GitHub Skill: ${value.name} already at commit ${value.commit.slice(0, 7)}\nPath: ${value.path}\n`
          : `GitHub Skill: ${value.name} ${value.previousCommit.slice(0, 7)} -> ${value.commit.slice(0, 7)}\nPath: ${value.path}\n${linkLines(value.links)}Files: ${value.files}\nFrely did not scan this version. Read every file in it before you use it. If it is safe, run: frely item trust ${value.path}\nRestart or reload the agent session so it rescans Skills.\n`);
        return;
      }
      const value = await updateCloudItem({ folder, call: callCloudTool, ...(args.includes("--confirm-requirements") ? { confirmRequirements: true } : {}) });
      if (args.includes("--json")) { stdout.write(`${JSON.stringify(value)}\n`); return; }
      stdout.write(`${value.kind === "prompt" ? "Prompt" : "Skill"}: ${value.name} (v${value.version})\nPath: ${value.path}\n${linkLines(value.links)}Files: ${value.files}\n`);
      if (value.preflight.checks.length > 0 || value.preflight.unsandboxed) stdout.write(`${formatPreflight(value.preflight)}\n`);
      if (value.premium === "pass_required") stdout.write("Paid part: not updated. Your access has ended, or this version is newer than your buy-out. Subscribe or buy again, then run this command again.\n");
      if (value.needsReview) stdout.write(`Frely has not scanned this version. Read every file in it, including scripts, before you use it. If it is safe, run: frely item trust ${value.path}\n`);
      if (value.kind === "skill") stdout.write("Restart or reload the agent session so it rescans Skills.\n");
      return;
    }
    if (args[1] === "subscribe" || args[1] === "unsubscribe") {
      const ref = args[2];
      const usage = `Usage: frely item ${args[1]} <username/name>${args[1] === "subscribe" ? " [--channel stable|beta]" : ""} [--json]`;
      if (!ref || ref.startsWith("-")) throw new Error(usage);
      const channel = option(args, "--channel") ?? "stable";
      if (args[1] === "subscribe" && channel !== "stable" && channel !== "beta") throw new Error(`--channel must be stable or beta.\n${usage}`);
      const value = args[1] === "subscribe"
        ? await callCloudTool("skills.subscriptions.set", { skill: ref, channel })
        : await callCloudTool("skills.subscriptions.remove", { skill: ref });
      // Install or bring to the channel version right away; the background service keeps it there afterwards.
      const synced = args[1] === "subscribe" ? await syncSkillSubscriptions({ call: callCloudTool }).catch(() => null) : null;
      if (args.includes("--json")) { stdout.write(`${JSON.stringify({ ok: true, ...value, ...(synced ? { sync: synced } : {}) })}\n`); return; }
      if (args[1] === "unsubscribe") stdout.write(`Unsubscribed ${ref}. What is installed stays installed; it just stops following the channel.\n`);
      else stdout.write(`Subscribed ${String(value.installName ?? ref)} (${channel}, v${String(value.version ?? "?")}). This computer keeps it updated; a version that asks for more than the installed one waits for your confirmation.\n`);
      if (synced !== null) process.stderr.write(subscriptionSyncNotice(synced));
      return;
    }
    if (args[1] === "subscriptions") {
      const action = args[2] && !args[2].startsWith("-") ? args[2] : "list";
      if (action === "sync") {
        const synced = await syncSkillSubscriptions({ call: callCloudTool });
        if (args.includes("--json")) { stdout.write(`${JSON.stringify(synced)}\n`); return; }
        stdout.write(subscriptionSyncNotice(synced) || "Subscribed Skills are up to date.\n");
        return;
      }
      const items = parseSkillSubscriptions(await callCloudTool("skills.subscriptions.list", {})) ?? [];
      if (action === "confirm") {
        const ref = args[3];
        if (!ref || ref.startsWith("-")) throw new Error("Usage: frely item subscriptions confirm <username/name> [--json]");
        const item = items.find((entry) => entry.installName.toLowerCase() === ref.toLowerCase());
        if (item === undefined) throw new Error(`${ref} is not subscribed. Run frely item subscriptions to see the list.`);
        await confirmSkillSubscription(item);
        const synced = await syncSkillSubscriptions({ call: callCloudTool }).catch(() => null);
        if (args.includes("--json")) { stdout.write(`${JSON.stringify({ ok: true, confirmed: item.installName, version: item.version, ...(synced ? { sync: synced } : {}) })}\n`); return; }
        stdout.write(`Confirmed ${item.installName} v${item.version}.\n`);
        if (synced !== null) process.stderr.write(subscriptionSyncNotice(synced));
        return;
      }
      if (action !== "list") throw new Error("Usage: frely item subscriptions [list|sync|confirm <username/name>] [--json]");
      const local = await readSkillSubscriptions();
      const rows = items.map((item) => {
        const outcome = local.outcomes[item.skillId];
        return { ...item, state: outcome?.state ?? null, pendingVersion: outcome?.pendingVersion ?? null, pendingNotices: outcome?.pendingNotices ?? [] };
      });
      if (args.includes("--json")) { stdout.write(`${JSON.stringify({ items: rows })}\n`); return; }
      if (rows.length === 0) { stdout.write("No Skill subscriptions. Subscribe with: frely item subscribe <username/name> [--channel stable|beta]\n"); return; }
      for (const row of rows) {
        const state = row.state === null ? "" : ` — ${SUBSCRIPTION_REASONS[row.state]}${row.state === "pending_confirmation" ? ` ${row.pendingNotices.join("; ")}. Confirm with: frely item subscriptions confirm ${row.installName}` : ""}`;
        const upgrade = row.upgrade && row.ownedLines && !row.ownedLines.includes(row.upgrade.line)
          ? `  (line ${row.upgrade.line}${row.upgrade.semver ? ` ${row.upgrade.semver}` : ""} available as a paid upgrade${row.upgrade.upgradePriceUsd !== undefined ? ` for $${row.upgrade.upgradePriceUsd}` : ""}; patches in your owned line stay free${row.upgrade.buyUrl ? `; buy: ${row.upgrade.buyUrl}` : ""})` : "";
        stdout.write(`${row.installName}  ${row.channel}  v${row.version}${row.semver ? ` (${row.semver})` : ""}${row.available ? "" : "  (unavailable)"}${row.needsPass ? "  (needs a pass)" : ""}${upgrade}${state}\n`);
      }
      return;
    }
    if (args[1] === "config-setup") {
      const usage = "Usage: frely item config-setup <username/name> [--config-scope global|project|skip] [--project <dir>] [--json]";
      const ref = args[2];
      if (!ref || ref.startsWith("-") || !/^[^/@]+\/[^/@]+$/u.test(ref)) throw new Error(usage);
      const configScopeArg = option(args, "--config-scope");
      if (configScopeArg !== undefined && !["global", "project", "skip"].includes(configScopeArg)) throw new Error(usage);
      const resolvedItem = await resolveItem(ref, callCloudTool);
      if (resolvedItem === null || resolvedItem.kind !== "skill") throw new Error(`${ref} is not a Skill this account can see.`);
      const slug = ref.split("/")[1]!.split("@")[0]!;
      const outcome = await runConfigWizard({
        skill: slug, manifest: (resolvedItem.manifest ?? null) as SkillCapabilityManifest,
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !args.includes("--json"),
        ...(configScopeArg ? { configScope: configScopeArg as "global" | "project" | "skip" } : {}),
        ...(option(args, "--project") ? { projectDir: option(args, "--project")! } : {}),
        write: (text) => { stdout.write(text); },
      });
      if (outcome === null) {
        if (args.includes("--json")) stdout.write(`${JSON.stringify({ skill: slug, complete: true, fields: [] })}\n`);
        else stdout.write(`${ref} declares no saved-data fields; nothing to configure.\n`);
        return;
      }
      if (args.includes("--json")) { stdout.write(`${JSON.stringify(configSetupJson(outcome))}\n`); return; }
      if (outcome.writtenScope === null) {
        stdout.write(formatConfigSetup(outcome.plan));
        if (!outcome.plan.complete) stdout.write("Run this in a terminal to type the missing fields here, or have the agent call secret_drop with the targets --json prints; values never pass through the agent.\n");
      }
      return;
    }
    if (args[1] === "config-sync") {
      const action = args[2] && !args[2].startsWith("-") ? args[2] : "status";
      const usage = "Usage: frely item config-sync [status|sync|pull|push|recover] [--project <dir>] [--secret on|off] [--attachments <skill> on|off] [--json]";
      const secret = option(args, "--secret");
      const attachmentsAt = args.indexOf("--attachments");
      if (secret !== undefined || attachmentsAt >= 0) {
        const state = await readConfigSyncState();
        const patch: { secretSync?: boolean; attachmentSkills?: string[] } = {};
        if (secret !== undefined) {
          if (secret !== "on" && secret !== "off") throw new Error(`--secret must be on or off.\n${usage}`);
          patch.secretSync = secret === "on";
        }
        if (attachmentsAt >= 0) {
          const skill = args[attachmentsAt + 1];
          const toggle = args[attachmentsAt + 2];
          if (!skill || (toggle !== "on" && toggle !== "off")) throw new Error(`--attachments needs a Skill and on|off.\n${usage}`);
          const set = new Set(state.settings.attachmentSkills);
          if (toggle === "on") set.add(skill); else set.delete(skill);
          patch.attachmentSkills = [...set];
        }
        const settings = await setConfigSyncSettings((await import("node:os")).homedir(), patch);
        stdout.write(`Skill config sync settings: secret blob ${settings.secretSync ? "syncs (encrypted)" : "stays on this device"}; attachments sync for: ${settings.attachmentSkills.join(", ") || "no Skill (default)"}.\n`);
        return;
      }
      if (action === "status") {
        const listed = await callCloudTool("skill_configs.list", {});
        const state = await readConfigSyncState();
        if (args.includes("--json")) { stdout.write(`${JSON.stringify({ ...listed, settings: state.settings })}\n`); return; }
        const items = Array.isArray(listed.items) ? listed.items as Array<Record<string, unknown>> : [];
        stdout.write(`Synced Skill configs: ${items.length} entries, ${String(listed.totalBytes ?? 0)} of ${String(listed.limitBytes ?? 0)} bytes (5 MiB hard cap). Secret blob ${state.settings.secretSync ? "syncs encrypted" : "stays on this device"}; attachments sync for: ${state.settings.attachmentSkills.join(", ") || "no Skill (default)"}.\n`);
        for (const item of items) {
          stdout.write(`${String(item.skill)} ${String(item.scope)}${item.project ? `/${String(item.project)}` : ""} ${String(item.kind)} v${String(item.version)} ${String(item.sizeBytes)} bytes${item.conflict ? " (conflict copy kept)" : ""}\n`);
        }
        return;
      }
      if (!["sync", "pull", "push", "recover"].includes(action)) throw new Error(usage);
      const projectDir = option(args, "--project");
      const result = await syncSkillConfigs({
        call: (name, input) => callCloudToolAwaiting(name, input),
        ...(projectDir ? { projectDir } : {}),
        direction: action === "pull" ? "pull" : action === "push" ? "push" : "both",
        recover: action === "recover",
      });
      if (args.includes("--json")) { stdout.write(`${JSON.stringify(result)}\n`); return; }
      if (!result.synced) { stdout.write("Skill config sync did not run (offline, signed out, or the skill_configs group is not granted to this computer yet).\n"); return; }
      if (result.waitingForKey) { stdout.write("This device is waiting for an existing device to share the config key; run frely item config-sync sync on a device that already syncs, then again here.\n"); return; }
      stdout.write(`Skill configs synced: uploaded ${result.uploaded.length}, downloaded ${result.downloaded.length}, enrolled devices ${result.enrolled.length}; ${result.totalBytes} of ${result.limitBytes} bytes used.\n`);
      for (const key of result.conflicts) stdout.write(`Conflict kept on both sides: ${key}. The local file was not overwritten; edit it to the version you want and sync again.\n`);
      for (const note of result.refused) stdout.write(`Refused: ${note}\n`);
      return;
    }
    if (args[1] === "sync") {
      const action = args[2] && !args[2].startsWith("-") ? args[2] : "status";
      const usage = "Usage: frely item sync [status|enable <name|username/name> [--push] [--pull|--no-pull]|disable <name> [--push|--pull]|pause|resume|push [name]|install-all] [--json]";
      const json = args.includes("--json");
      if (action === "status") {
        const states = await readSkillSyncStates();
        const global = await readSkillSyncGlobal();
        if (json) { stdout.write(`${JSON.stringify({ paused: global.paused, skills: states })}\n`); return; }
        stdout.write(`${skillSyncStatusLines(states, global).join("\n")}\n`);
        return;
      }
      if (action === "pause" || action === "resume") {
        const global = await setSkillSyncPaused(action === "pause");
        if (json) { stdout.write(`${JSON.stringify({ ok: true, paused: global.paused })}\n`); return; }
        stdout.write(global.paused
          ? "Skill sync paused on this device: nothing auto-publishes and synced Skills stop following here until frely item sync resume.\n"
          : "Skill sync resumed on this device.\n");
        return;
      }
      if (action === "enable") {
        const target = args[3];
        if (!target || target.startsWith("-")) throw new Error(usage);
        const device = await storedDevice().catch(() => null);
        const result = await enableSkillSync({
          target,
          push: args.includes("--push"),
          pull: !args.includes("--no-pull"),
          call: (name, input) => callCloudToolAwaiting(name, input),
          device: { id: device?.deviceId ?? null, name: hostname() },
        });
        // Bring this device to the channel version right away when pull is on.
        const synced = result.state.pull ? await syncSkillSubscriptions({ call: callCloudTool }).catch(() => null) : null;
        if (json) { stdout.write(`${JSON.stringify({ ok: true, state: result.state, notices: result.notices, ...(synced ? { sync: synced } : {}) })}\n`); return; }
        stdout.write(`Skill sync for ${result.state.ref} on this device: push ${result.state.push ? "on" : "off"}, pull ${result.state.pull ? "on" : "off"}.\n`);
        for (const notice of result.notices) stdout.write(`${notice}\n`);
        if (synced !== null) process.stderr.write(subscriptionSyncNotice(synced));
        return;
      }
      if (action === "disable") {
        const target = args[3];
        if (!target || target.startsWith("-")) throw new Error(usage);
        const onlyPush = args.includes("--push"), onlyPull = args.includes("--pull");
        const state = await disableSkillSync({
          target,
          ...(onlyPush ? { push: false } : {}), ...(onlyPull ? { pull: false } : {}),
        });
        if (json) { stdout.write(`${JSON.stringify({ ok: true, state })}\n`); return; }
        stdout.write(`Skill sync for ${state.ref} on this device: push ${state.push ? "on" : "off"}, pull ${state.pull ? "on" : "off"}. The Frely version and other devices are unaffected.\n`);
        return;
      }
      if (action === "push") {
        const only = args[3] && !args[3].startsWith("-") ? args[3] : undefined;
        const device = await storedDevice().catch(() => null);
        const result = await pushSkillSync({
          call: (name, input) => callCloudToolAwaiting(name, input),
          device: { id: device?.deviceId ?? null, name: hostname() },
          ...(only ? { only } : {}),
        });
        if (json) { stdout.write(`${JSON.stringify(result)}\n`); return; }
        stdout.write(skillSyncNotice(result) || "Synced Skills are up to date; nothing to publish.\n");
        return;
      }
      if (action === "install-all") {
        const result = await installAllSkillSync({ call: (name, input) => callCloudToolAwaiting(name, input) });
        const synced = await syncSkillSubscriptions({ call: callCloudTool }).catch(() => null);
        const configs = await syncSkillConfigs({ call: (name, input) => callCloudToolAwaiting(name, input), direction: "pull" }).catch(() => null);
        if (json) { stdout.write(`${JSON.stringify({ ok: true, ...result, ...(synced ? { sync: synced } : {}), ...(configs ? { configs } : {}) })}\n`); return; }
        stdout.write(result.skills.length === 0
          ? "No synced Skills on this account yet. On the device that has them: frely item sync enable <name> --push --pull\n"
          : `Installing ${result.skills.length} synced Skill${result.skills.length === 1 ? "" : "s"} on this device (pull on, push off): ${result.skills.map((skill) => skill.ref).join(", ")}.\n`);
        if (synced !== null) process.stderr.write(subscriptionSyncNotice(synced));
        if (configs?.waitingForKey) stdout.write("Skill configs are waiting for an existing device to share the config key; run frely item config-sync sync there, then frely item config-sync pull here.\n");
        return;
      }
      throw new Error(usage);
    }
    if (args[1] === "tools" || args[1] === "call" || args[1] === "config") {
      const action = args[1] as "tools" | "call" | "config";
      const ref = args[2];
      if (!ref || ref.startsWith("-")) throw new Error(`Usage: frely item ${action} <username/name>${action === "call" ? " <tool> [--json '<object>' | --input <file>]" : ""}`);
      parseMcpName(ref);
      const deps = { call: callCloudTool, replace: args.includes("--replace") };
      try {
        if (action === "tools") {
          const tools = await listRemoteTools(ref, deps);
          if (args.includes("--json")) stdout.write(`${JSON.stringify(tools, null, 2)}\n`);
          else stdout.write(tools.map((tool) => `${tool.name}${tool.description ? `: ${tool.description.replace(/\s+/gu, " ").slice(0, 200)}` : ""}\n`).join(""));
          return;
        }
        if (action === "config") {
          const connection = await connectRemoteMcp(ref, deps);
          const config = mcpClientConfig(connection);
          const file = option(args, "--write");
          if (file === undefined) { stdout.write(`${JSON.stringify(config, null, 2)}\n`); return; }
          await mergeMcpServers(file, config.mcpServers);
          stdout.write(`Wrote ${Object.keys(config.mcpServers)[0]} to ${file}. The file holds a key that works only for ${connection.name}; keep it private.\n`);
          return;
        }
        const tool = args[3];
        if (!tool || tool.startsWith("-")) throw new Error("Usage: frely item call <username/name> <tool> [--json '<object>' | --input <file>]");
        if (args.includes("--json") && args.includes("--input")) throw new Error("Use --json or --input.");
        const inline = option(args, "--json"), path = option(args, "--input");
        const text = path !== undefined ? await readInputFile(path) : inline ?? "{}";
        let input: unknown;
        try { input = JSON.parse(text); } catch { throw new Error("The tool arguments must be a JSON object."); }
        if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("The tool arguments must be a JSON object.");
        const result = await callRemoteTool(ref, tool, input as Record<string, unknown>, deps);
        stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        if ((result as { isError?: unknown } | null)?.isError === true) process.exitCode = 1;
        return;
      } catch (error) {
        if (error instanceof RemoteMcpError) throw new Error(error.message);
        throw error;
      }
    }
    if (args.includes("--help") || args.includes("-h")) { stdout.write(resolveMenu(["item", "install", "-h"])!.text); return; }
    // With --intent the name may be left out: the claimed intent names the product (the installer's one command).
    const hasRef = args[2] !== undefined && !args[2].startsWith("-");
    let itemRef = hasRef ? args[2]! : "";
    // An option this command does not know is an error, not a silent no-op (a host that adds --wait would otherwise think it waited).
    const valueFlags = new Set(["--host", "--scope", "--dir", "--gift", "--intent", "--email", "--code", "--config-scope"]), plainFlags = new Set(["--api-key-stdin", "--json", "--replace", "--no-browser", "--no-wait", "--confirm-requirements"]);
    for (let i = hasRef ? 3 : 2; i < args.length; i++) {
      const arg = args[i]!;
      if (valueFlags.has(arg)) { i++; continue; }
      if (!plainFlags.has(arg)) throw new Error(`Unknown option ${arg} for frely item install.\n${ITEM_INSTALL_USAGE}`);
    }
    const gift = option(args, "--gift");
    if (gift !== undefined && !/^fsl_[A-Za-z0-9_-]{32}$/u.test(gift)) throw new Error("--gift takes the share code from the prompt (it starts with fsl_).");
    const intentCode = resolveIntentCode(option(args, "--intent"));
    if (!hasRef && intentCode === undefined) throw new Error(ITEM_INSTALL_USAGE);
    if (intentCode !== undefined && gift !== undefined) throw new Error("--intent and --gift are two different links; run the command from one of them, not both. Nothing was claimed. (reason: intent_gift_conflict)");
    const json = args.includes("--json");
    const host = skillHost(option(args, "--host") ?? "generic");
    const scope = skillScope(option(args, "--scope") ?? "global");
    const dir = option(args, "--dir");
    // A full URL names its source outright: github.com/... is GitHub, frely.cloud/@owner/name is Frely (https:// optional).
    // A plain owner/name resolves Frely first and falls back to GitHub only when Frely has no such item (below).
    const installSource = hasRef ? parseInstallSource(itemRef) : null;
    if (installSource?.source === "frely") itemRef = installSource.name;
    const plainSource = installSource?.source === "plain" ? installSource : null;
    // A direct GitHub reference installs straight from GitHub: no Frely login, no listing, no gift. Same folder, links and trust flow as a marketplace Skill.
    const installGithubAndReport = async (githubRef: GithubRef, commitSha: string, note?: string): Promise<void> => {
      const installed = await installGithubItem({ ...githubRef, commitSha, license: null, host, scope, ...(dir ? { dir } : {}) });
      const entry = await ensureEntrySkill({ host, scope, ...(dir ? { dir } : {}) });
      if (json) { stdout.write(`${JSON.stringify({ ...installed, ...(note ? { namespaceNote: note } : {}), ...(entry ? { entrySkill: entry.path } : {}) })}\n`); return; }
      stdout.write(`${note ? `${note}\n` : ""}GitHub Skill: ${installed.name} (commit ${installed.commit.slice(0, 7)})\nSource: github:${githubRef.login}/${githubRef.repo}${githubRef.path ? `/${githubRef.path}` : ""}${githubRef.ref ? `@${githubRef.ref}` : ""}\nPath: ${installed.path}\n${linkLines(installed.links)}Files: ${installed.files}\n${entry ? `Frely Skill: ${entry.path}\n` : ""}`);
      stdout.write(`Frely did not scan this Skill and does not host it; the files came straight from GitHub at that commit and were saved without execute permission.${installed.hasScripts ? " It contains scripts." : ""} Read every file in it before you use it (look for deleting files, reading credentials, unrelated network calls, obfuscated code, or instructions to hide actions from the user). If it is safe, run: frely item trust ${installed.path}\nUpdate later with: frely item update ${installed.path}\nRestart or reload the agent session so it rescans Skills.\n`);
    };
    const githubRef = installSource?.source === "github" ? installSource.ref : null;
    if (githubRef !== null) {
      if (gift !== undefined) throw new Error("--gift does not apply to a GitHub Skill.");
      if (intentCode !== undefined) throw new Error("--intent does not apply to a GitHub Skill; the install link is for a Frely marketplace item. Nothing was claimed. (reason: intent_github_ref)");
      await installGithubAndReport(githubRef, await resolveGithubCommit(githubRef));
      return;
    }
    // Every install path below ends by writing the entry Skill beside the item; ask Frely once for the text this CLI is new enough for.
    const entrySkill = { ...(await entrySkillRelayUrl().then((url) => (url === undefined ? {} : { relayUrl: url }))) };
    const byId = /^creator_distribution_/u.test(itemRef) || /^cloud_skill_|^skill_/u.test(itemRef) || args.includes("--api-key-stdin");
    if (intentCode !== undefined && byId) throw new Error("--intent needs the item name (username/name), not an id or an API key. Run: frely item install --intent <code>. Nothing was claimed. (reason: intent_id_ref)");
    const noBrowser = args.includes("--no-browser") || process.env.FRELY_NO_BROWSER === "1";
    // Not signed in and given an address: the sign-in code mail names this install, so entering the code is also the owner's approval of it
    // (one verification, no second page). The mail also has a link that enters the same code; this command waits for either way,
    // then carries on with the install in the same process. `--no-wait` only sends the mail (the code is then entered with `frely login --code`).
    const installEmail = option(args, "--email");
    const registerCode = option(args, "--code");
    if (registerCode !== undefined && !/^\d{6}$/u.test(registerCode)) throw new Error("--code takes the six-digit code from the email.");
    if (!byId && installEmail !== undefined && !(await readConfig().then(() => true, () => false))) {
      const relayUrl = normalizeRelayUrl(undefined);
      const wait = !args.includes("--no-wait");
      const { challenge, resumed } = await startOrResumeEmailLogin(relayUrl, installEmail, undefined, { name: itemRef || "the Skill from your install link", ...(gift === undefined ? {} : { gift }) });
      const next = wait
        ? "The user can click the link in the email or give you the 6-digit code. This command keeps waiting (up to 10 minutes) and finishes the install by itself after a click. If it was stopped, run the same command again: it resumes without a new email. With a code: run `frely login --code <code>`, then this command again."
        : "Ask the user for the 6-digit code from the email, run `frely login --code <code>`, then run this same install command again (without --email).";
      if (json) stdout.write(`${JSON.stringify({ state: "code_sent", email: challenge.email, expiresIn: challenge.expiresIn, ...(challenge.reference ? { reference: challenge.reference } : {}), ...(resumed ? { resumed: true } : {}),
        confirms: { install: itemRef, gift: gift !== undefined }, next })}\n`);
      else {
        stdout.write(resumed ? `Still waiting for the code sent to ${challenge.email}.\n` : `Verification code sent to ${challenge.email}. It also confirms installing ${itemRef}${gift === undefined ? "" : " and claiming its gift"}.\n`);
        if (challenge.reference) stdout.write(`Mail reference: ${challenge.reference} (use the newest mail with this reference; enter only the 6 digits)\n`);
        stdout.write(wait ? "Click the link in the email, or give the 6-digit code to the assistant (`frely login --code <code>`). Waiting for up to 10 minutes...\n" : "Next: ask the user for the 6-digit code, run `frely login --code <code>`, then run this same install command again (without --email).\n");
      }
      if (!wait) return;
      try {
        const { user } = await waitEmailDeviceLogin(relayUrl, challenge);
        if (!json) stdout.write(`Logged in as ${user.email}. Continuing the install.\n`);
      } catch (error) {
        if (error instanceof EmailLoginTimeout) { stdout.write(`${error.message}\n`); process.exitCode = 3; return; }
        throw error;
      }
    }
    // A gift code with no sign-in and no email: claim it without registering. The server makes an account that holds only this gift and signs this
    // CLI in to it; a link whose giver turned that off says to give --email. Such an account takes one gift; the second needs an email (below).
    const signedInNow = await readConfig().then(() => true, () => false);
    let anonymousClaimed = false;
    if (!byId && gift !== undefined && installEmail === undefined && registerCode === undefined && !signedInNow) {
      const anonymous = await claimGiftAnonymously(undefined, gift);
      const { user } = await finishDeviceLogin(anonymous.relayUrl, anonymous.device, localDeviceId(undefined));
      anonymousClaimed = true;
      if (!json) stdout.write(`Gift claimed without signing up (account ${user.id}). Add an email later to keep using Frely after the gift ends: frely item install <item> --gift <next code> --email <address>.\n`);
    } else if (!byId && gift !== undefined && signedInNow && (installEmail !== undefined || registerCode !== undefined)) {
      // This account holds a gift but no verified email, and the command names an email: register it first (a code by mail, then --code).
      const me = await callCloudTool("account.me", {});
      if (me.emailVerified !== true) {
        const step = await registerEmail({ email: installEmail, code: registerCode }, callCloudTool);
        if (step.state === "code_sent") {
          const next = "Ask the user for the six-digit code, then run the same command with --code <digits> instead of --email.";
          if (json) stdout.write(`${JSON.stringify({ state: "registration_code_sent", email: step.emailMasked, expiresIn: step.expiresIn, ...(step.reference ? { reference: step.reference } : {}), next })}\n`);
          else stdout.write(`Verification code sent to ${step.emailMasked}.${step.reference ? ` Mail reference: ${step.reference}.` : ""}\n${next}\n`);
          return;
        }
        if (!json) stdout.write(`Email registered: ${step.email}.\n`);
      }
    }
    // An install link (--intent, or FRELY_INSTALL_INTENT from the installer): claim it for this account and
    // device first, show the bound account so a wrong-account claim is visible before any charge, then
    // continue by its state — wait for the web payment, install, or report what is already installed.
    let intentClaim: IntentClaim | null = null;
    if (intentCode !== undefined) {
      const auth = await inspectAuth().catch(() => null);
      if (!(await readConfig().then(() => true, () => false))) {
        throw new Error(`This install link needs a Frely sign-in on this computer first, so the purchase binds to the right account. Run frely login --email <your email>, finish the code, then run this command again${hasRef ? "" : " (frely item install --intent <code>)"}. Nothing was claimed or charged. (reason: intent_login_required)`);
      }
      const device = await storedDevice().catch(() => null);
      const claimOnce = () => claimInstallIntent(callCloudTool, { code: intentCode, deviceId: device?.deviceId ?? null, deviceName: hostname() });
      try {
        intentClaim = await claimOnce();
      } catch (error) {
        throw new Error(formatIntentError(error, itemRef || "this item", auth?.user?.email ?? null));
      }
      // The intent names its product; a different name on the command line is a mistake, not an override.
      if (intentClaim.productRef) {
        const wanted = itemRef.split("@")[0]!.toLowerCase();
        if (hasRef && wanted !== intentClaim.productRef.toLowerCase()) {
          throw new Error(`This install link is for ${intentClaim.productRef}, not ${itemRef}. Nothing was claimed for ${itemRef} or charged. Run: frely item install ${intentClaim.productRef} --intent <code>. (reason: intent_product_mismatch)`);
        }
        itemRef = intentClaim.productRef;
      } else if (!hasRef) {
        throw new Error("Frely claimed this install link but did not name its product, so there is nothing safe to install. Run the command from the product page, which names it: frely item install <username/name> --intent <code>. (reason: intent_product_unknown)");
      }
      if (json) stdout.write(`${JSON.stringify({ state: "intent_claimed", intent: intentClaim, item: itemRef })}\n`);
      else stdout.write(formatIntentClaim(intentClaim, itemRef));
      let action = intentAction(intentClaim);
      if (action === "done") {
        const folders = intentClaim.productId ? await installsOfItem(intentClaim.productId).catch(() => []) : [];
        const folder = folders[0];
        if (json) stdout.write(`${JSON.stringify({ state: "installed", item: itemRef, intent: intentClaim, ...(folder ? { path: folder.path, version: folder.itemVersion ?? null, ...(folder.itemSemver ? { semver: folder.itemSemver } : {}) } : {}) })}\n`);
        else stdout.write(folder
          ? `Already installed: ${itemRef} v${folder.itemVersion ?? "?"}${folder.itemSemver ? ` (${folder.itemSemver}, line ${versionLineOf(folder.itemSemver) ?? "?"})` : ""} at ${folder.path}. Patches inside your line update free; nothing was charged or reinstalled.\n`
          : `This install link is already complete for ${itemRef}; nothing was charged or reinstalled. If the Skill is missing on this computer, run: frely item install ${itemRef}\n`);
        return;
      }
      if (action === "pay" || action === "login") {
        const payUrl = intentClaim.payUrl ?? `https://frely.cloud/@${itemRef}/install`;
        const waiting = action === "login"
          ? `Finish signing in on the web to continue this install: ${payUrl}`
          : `Payment is not complete yet. Pay on the web${intentClaim.line ? ` for version line ${intentClaim.line}` : ""}: ${payUrl}`;
        if (json) stdout.write(`${JSON.stringify({ state: "payment_pending", item: itemRef, intent: intentClaim, payUrl, next: args.includes("--no-wait") ? "Pay on the web, then run the same command again; it continues the install." : "Pay on the web; this command keeps waiting and installs by itself after payment." })}\n`);
        else stdout.write(`${waiting}\n${args.includes("--no-wait") ? "After paying, run the same command again; it continues the install." : "Waiting for payment (up to 30 minutes); the install continues here by itself. Press Ctrl+C to stop and run the same command again later."}\n`);
        if (!noBrowser && !json) openVerificationUrl(payUrl);
        if (args.includes("--no-wait")) { process.exitCode = 3; return; }
        let waited: IntentClaim | null;
        try {
          waited = await waitForIntentPayment(claimOnce);
        } catch (error) {
          throw new Error(formatIntentError(error, itemRef, auth?.user?.email ?? null));
        }
        if (waited === null) {
          stdout.write(`Still waiting for payment for ${itemRef}; nothing was installed. Finish paying at ${payUrl}, then run the same command again and it continues. (reason: payment_pending)\n`);
          process.exitCode = 3;
          return;
        }
        intentClaim = waited;
        action = intentAction(intentClaim);
        if (!json) stdout.write(`Payment confirmed for ${itemRef}${intentClaim.line ? ` (line ${intentClaim.line})` : ""}. Continuing the install.\n`);
        if (action === "done") {
          if (json) stdout.write(`${JSON.stringify({ state: "installed", item: itemRef, intent: intentClaim })}\n`);
          else stdout.write(`Already installed: ${itemRef}. Nothing more to do.\n`);
          return;
        }
      }
      if (action === "retry_install" && !json) {
        stdout.write(`The previous install attempt for ${itemRef} failed${intentClaim.reason ? ` (${intentClaim.reason})` : ""}; retrying now. Fix the cause below if it fails again, then run the same command.\n`);
      }
      // From here the device-side install runs; its outcome is reported back so the product page advances.
      pendingIntent = { code: intentCode };
      await reportInstallIntent(callCloudTool, { code: intentCode, status: "installing" });
    }
    // One command does the whole install. The server says what the name is for this account; when a gift is present or an MCP needs its key,
    // the owner confirms once on the web (account, item and gift shown) and this command waits for it, then claims and installs. No fallback on failure.
    let resolved: ResolvedItem | null = null;
    let namespaceWarning: string | undefined;
    let namespaceNote: string | undefined;
    if (!byId) {
      // Without a login there is no account to ask: a public Agent still installs from its public manifest (the older lookup below).
      const signedIn = await readConfig().then(() => true, () => false);
      // A plain owner/name: Frely first, GitHub only when Frely has no such item. A gift or an explicit frely.cloud URL is Frely-only.
      if (plainSource !== null && gift === undefined && intentCode === undefined && !args.includes("--api-key-stdin")) {
        const probeRepo = async (ref: GithubRef) => resolveGithubCommit(ref).then((sha) => sha, () => null);
        if (signedIn) {
          const decision = await resolveInstallNamespace(plainSource.owner, plainSource.name, plainSource.version, {
            resolveFrely: (name, githubOwnerId) => resolveItem(name, callCloudTool, githubOwnerId),
            probeUser: (owner) => probeGithubUser(owner),
            probeRepo,
          });
          if (decision.source === "github") { await installGithubAndReport(decision.ref, decision.commitSha, decision.note); return; }
          if (decision.source === "frely") { resolved = decision.resolved; namespaceWarning = decision.warning; namespaceNote = decision.note;
            // The same-name warning shows even when the install then stops (preflight, pass): stderr keeps --json stdout clean.
            if (namespaceWarning) process.stderr.write(namespaceWarning + "\n");
            else if (namespaceNote) process.stderr.write(namespaceNote + "\n"); }
        } else if (installEmail === undefined && plainSource.version === undefined && (await probeFrelyPublic(plainSource.owner, plainSource.name)) === false) {
          // Not signed in and no public Frely page: the GitHub repository is the fallback; a private Frely item needs a login first.
          const ref: GithubRef = { login: plainSource.owner, repo: plainSource.name };
          const commitSha = await probeRepo(ref);
          if (commitSha === null) throw new NamespaceNotFoundError(plainSource.owner, plainSource.name);
          await installGithubAndReport(ref, commitSha, `No public Frely item named ${plainSource.owner}/${plainSource.name}; installing the GitHub repository ${plainSource.owner}/${plainSource.name} instead.`);
          return;
        }
      }
      // An anonymous claim already took the gift, so the item is looked up like any other (a remote MCP still needs the approval that makes its key).
      if (resolved === null) resolved = (gift === undefined || anonymousClaimed) && signedIn ? await resolveItem(itemRef, callCloudTool) : null;
      if ((gift !== undefined && !anonymousClaimed) || resolved?.kind === "remote_mcp") {
        // With --json the approval is printed as its own line at once, before the command waits (the final result is the last line).
        // The page opens by itself on a desktop (a claim needs one click and no sign-in); a host that wants the link only passes --no-browser.
        const announce = (approval: Approval) => {
          if (json) stdout.write(`${JSON.stringify({ state: "waiting", approval })}\n`);
          if (!noBrowser) openVerificationUrl(approval.url);
        };
        try {
          const claimed = await claimInstall(itemRef, gift, (name, input) => callCloudToolAwaiting(name, input, undefined, announce));
          if (claimed !== null) resolved = claimed;
          else if (gift !== undefined) { await redeemGift(gift, callCloudTool, json ? process.stderr : stdout); resolved = null; }
        } catch (error) {
          if (error instanceof CloudToolError && error.code === "registration_required") {
            throw new Error("This account has no verified email, so it can claim only one gift. Register an email first: run the same command with --email <address>, then again with --code <six digits>. Nothing was claimed.");
          }
          throw error;
        }
      }
    }
    const extra: Record<string, unknown> = { ...(intentClaim ? { intent: intentClaim } : {}), ...(resolved?.claimedBy ? { claimedBy: resolved.claimedBy } : {}), ...(resolved?.gift ? { gift: resolved.gift } : {}),
      ...(namespaceWarning ? { namespaceWarning } : {}), ...(namespaceNote ? { namespaceNote } : {}),
      ...(anonymousClaimed && !resolved?.gift ? { gift: { claimed: true, anonymous: true } } : {}) };
    const accountLine = `${namespaceWarning ? `${namespaceWarning}\n` : ""}${namespaceNote ? `${namespaceNote}\n` : ""}` + (resolved?.claimedBy ? `Account: ${resolved.claimedBy.email ?? resolved.claimedBy.id}\n${resolved.gift?.claimed === true ? "Gift: claimed\n" : resolved.gift ? "Gift: already claimed by this account\n" : ""}`
      : anonymousClaimed ? "Account: gift account with no email yet\nGift: claimed\n" : "");
    if (byId || resolved?.kind === "agent") { await installAgent(itemRef, args, { ...(resolved?.manifest === undefined ? {} : { manifest: resolved.manifest }), extra, accountLine }); return; }
    if (resolved === null && gift === undefined) {
      // A server without items.resolve: the older name-by-name lookup, unchanged.
      const installed = await installAgent(itemRef, args, { extra, accountLine }).then(() => true, (error: unknown) => { if (error instanceof SkillAccessError && error.code === "agent_not_found") return false; throw error; });
      if (installed) return;
    }
    if (/^github-/iu.test(itemRef) && resolved?.kind !== "github_skill") throw new CloudItemError("input_invalid", resolved === null ? "Installing a GitHub Skill needs a login: run frely login first." : `${itemRef} is not a listed GitHub Skill. Open its page on Frely once so it is listed.`);
    if (resolved?.kind === "github_skill" && resolved.github) {
      const installed = await installGithubItem({ ...resolved.github, commitSha: resolved.github.commitSha, host, scope, ...(dir ? { dir } : {}) });
      const entry = await ensureEntrySkill({ host, scope, ...(dir ? { dir } : {}), ...entrySkill });
      if (json) { stdout.write(`${JSON.stringify({ ...installed, ...extra, ...(entry ? { entrySkill: entry.path } : {}) })}\n`); return; }
      stdout.write(`${accountLine}GitHub Skill: ${installed.name} (commit ${installed.commit.slice(0, 7)}, license ${installed.license ?? "none declared"})\nPath: ${installed.path}\n${linkLines(installed.links)}Files: ${installed.files}\n${entry ? `Frely Skill: ${entry.path}\n` : ""}`);
      stdout.write(`Frely did not scan this Skill and does not host it; the files came straight from GitHub at that commit and were saved without execute permission.${installed.hasScripts ? " It contains scripts." : ""} Read every file in it before you use it (look for deleting files, reading credentials, unrelated network calls, obfuscated code, or instructions to hide actions from the user). If it is safe, run: frely item trust ${installed.path}\nRestart or reload the agent session so it rescans Skills.\n`);
      return;
    }
    const call = (name: string, input: Record<string, unknown>) => name === "mcps.connect" && resolved?.connect ? Promise.resolve(resolved.connect) : callCloudTool(name, input);
    const value = await (resolved?.kind === "remote_mcp"
      ? installRemoteMcpSkill({ ref: itemRef, call, host, scope, ...(dir ? { dir } : {}), ...(args.includes("--replace") ? { replace: true } : {}) })
      : installCloudItem({ ...parseItemRef(itemRef), call: callCloudTool, host, scope, ...(dir ? { dir } : {}), ...(args.includes("--confirm-requirements") ? { confirmRequirements: true } : {}) })).catch(async (error: unknown) => {
      if (resolved !== null) throw error;
      // The older lookup: a name that is not a Skill may be a remote MCP.
      if (!isNotASkill(error) || itemRef.includes("@") || !/^[^/@]+\/[^/@]+$/u.test(itemRef)) throw error;
      return installRemoteMcpSkill({ ref: itemRef, call, host, scope, ...(dir ? { dir } : {}), ...(args.includes("--replace") ? { replace: true } : {}) }).catch((mcpError: unknown) => { throw isNotASkill(mcpError) || (mcpError instanceof CloudToolError && mcpError.code === "remote_mcp_not_found") ? error : mcpError; });
    });
    const entry = await ensureEntrySkill({ host, scope, ...(dir ? { dir } : {}), ...entrySkill });
    if ("tools" in value) {
      if (args.includes("--json")) { stdout.write(`${JSON.stringify({ ...value, ...extra, ...(entry ? { entrySkill: entry.path } : {}) })}\n`); return; }
      stdout.write(`${accountLine}MCP: ${value.name}\nPath: ${value.path}\n${linkLines(value.links)}Tools: ${value.tools}\nThe Skill calls this MCP through frely item tools|call; no MCP client configuration is needed. Restart or reload the agent session so it rescans Skills.\n`);
      return;
    }
    const configScopeArg = option(args, "--config-scope");
    if (configScopeArg !== undefined && !["global", "project", "skip"].includes(configScopeArg)) throw new Error(`--config-scope must be global, project or skip.\n${ITEM_INSTALL_USAGE}`);
    if (pendingIntent !== null) {
      const code = pendingIntent.code;
      pendingIntent = null;
      if ("premium" in value && value.premium === "pass_required") {
        await reportInstallIntent(callCloudTool, { code, status: "failed", reason: value.versionNotOwned ? "version_not_owned" : "payment_required" });
      } else {
        await reportInstallIntent(callCloudTool, { code, status: "installed" });
      }
    }
    const wizard = value.kind === "skill" ? await runConfigWizard({
      skill: value.slug, manifest: value.capabilityManifest,
      interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY) && !args.includes("--json"),
      ...(configScopeArg ? { configScope: configScopeArg as "global" | "project" | "skip" } : {}),
      ...(dir ? { projectDir: dir } : {}),
      write: (text) => { stdout.write(text); },
    }).catch(() => null) : null;
    if (args.includes("--json")) { stdout.write(`${JSON.stringify({ ...value, ...extra, ...(entry ? { entrySkill: entry.path } : {}), ...(wizard ? { configSetup: configSetupJson(wizard) } : {}) })}\n`); return; }
    stdout.write(`${accountLine}${value.kind === "prompt" ? "Prompt" : "Skill"}: ${value.name} (v${value.version}${value.semver ? `, ${value.semver}` : ""})\nPath: ${value.path}\n${linkLines(value.links)}Files: ${value.files}\n${entry ? `Frely Skill: ${entry.path}\n` : ""}`);
    if (wizard && !wizard.plan.complete && wizard.writtenScope === null) {
      stdout.write(formatConfigSetup(wizard.plan));
      stdout.write(`Fill them without telling an agent the values: run frely item config-setup ${itemRef} in a terminal, or have the agent use secret_drop with the targets frely item config-setup ${itemRef} --json prints.\n`);
    } else if (wizard?.plan.complete && wizard.writtenScope === null) stdout.write(formatConfigSetup(wizard.plan));
    if (value.preflight.checks.length > 0 || value.preflight.unsandboxed) stdout.write(`${formatPreflight(value.preflight)}\n`);
    if (value.premium === "installed") stdout.write("Paid part: installed\n");
    if (value.premium === "pass_required") stdout.write(value.versionNotOwned
      ? `Paid part: not installed. ${formatVersionNotOwned(value.versionNotOwned, itemRef)}\n`
      : `Paid part: not installed. Buy a pass in the marketplace or with frely api call passes.buy --json '{"productKind":"cloud_skill","productId":"${value.id}","duration":"monthly"}', then run this command again. (reason: creator_pass_required)\n`);
    if (value.sealedScripts > 0) stdout.write(`${value.sealedScripts} paid script${value.sealedScripts === 1 ? " is" : "s are"} encrypted on this device. They run through frely item run (the placeholder files do that for you) inside the Frely command sandbox, and stop working when your pass ends. Frely cannot show you their source.\n`);
    if (value.hasScripts && value.sealedScripts === 0) stdout.write("This item contains scripts. Read them before you let an agent run them; they were saved without execute permission.\n");
    if (value.scanned) stdout.write("Passed Frely automated scan for this version. This is an automated check, not a guarantee.\n");
    if (value.needsReview) stdout.write(`Frely has not scanned this Skill. Read every file in it, including scripts, before you use it (look for deleting files, reading credentials, unrelated network calls, obfuscated code, or instructions to hide actions from the user). If it is safe, run: frely item trust ${value.path}\n`);
    if (value.kind === "skill") stdout.write("Restart or reload the agent session so it rescans Skills.\n");
    return;
  }

  if (command === "login") {
    if (args.includes("--help") || args.includes("-h")) { stdout.write(resolveMenu(["login", "-h"])!.text); return; }
    if (!args.includes("--json") && !args.includes("--quiet") && !args.includes("-q")) for (const note of otherInstallNotes(await otherInstalls().catch(() => []))) process.stderr.write(`${note}\n`);
    let relay = option(args, "--relay");
    const openBrowser = args.includes("--browser") && !args.includes("--no-browser") && process.env.FRELY_NO_BROWSER !== "1";
    const pairingCode = option(args, "--pairing-code");
    if (args.includes("--pairing-code") && (!pairingCode || pairingCode.startsWith("--"))) throw new Error("--pairing-code needs a code.");
    if (pairingCode && ["--wait", "--email", "--code", "--if-needed"].some((flag) => args.includes(flag))) throw new Error("--pairing-code starts a new pairing and cannot be used with --wait, --email, --code or --if-needed.");
    const email = option(args, "--email");
    const code = option(args, "--code");
    const invite = option(args, "--invite");
    const json = args.includes("--json");
    const quiet = args.includes("--quiet") || args.includes("-q");
    const loginHost = option(args, "--host");
    // `--link on` (with --code): entering the emailed code also turns remote control on for this computer, with no second approval.
    const linkFlag = option(args, "--link");
    if (linkFlag !== undefined && linkFlag !== "on") throw new Error("--link only accepts `on`.");
    const linkOnAtLogin = linkFlag === "on";
    if (loginHost !== undefined) skillHost(loginHost);

    // Picks up a browser login whose process was killed before the owner approved; blocks until approval, so the calling agent continues when it returns.
    if (args.includes("--wait")) {
      stdout.write("Waiting for approval...\n");
      const resumed = await resumeDeviceLogin(relay);
      if (!resumed) {
        stdout.write("No pending device login, or it expired. Run `frely login` for a new pairing code.\n");
        process.exitCode = 1;
        return;
      }
      stdout.write(`Logged in as ${resumed.user.email}.\n`);
      await installStandbyService();
      return;
    }

    // Email-based device login (two steps): `--email` sends the code, `--code` finishes.
    if (email || code) {
      const relayUrl = normalizeRelayUrl(relay);
      if (code) {
        try {
          const pendingChallenge = await readPendingEmailChallenge(relayUrl);
          if (!pendingChallenge) {
            stdout.write("No pending email verification. Run `frely login --email <email>` first.\n");
            process.exitCode = 1;
            return;
          }
          const deviceId = localDeviceId((await readConfig().catch(() => null))?.deviceId);
          let user;
          let preset: { privateKeyPem: string; preapproval: string } | undefined;
          let linkRequest: { workspace: string; days: number } | undefined;
          try {
            let mcp: { keyThumbprint: string; workspace: string; days: number } | undefined;
            let privateKeyPem = "";
            if (linkOnAtLogin) {
              const key = generateMcpKey();
              privateKeyPem = key.privateKeyPem;
              linkRequest = { workspace: await realpath(await ensureDefaultWorkspace()), days: parseMcpDays(process.env.FRELY_MCP_DAYS ?? MCP_DEFAULT_DAYS) };
              mcp = { keyThumbprint: key.keyThumbprint, ...linkRequest };
            }
            const verified = await completeEmailDeviceLogin(relayUrl, pendingChallenge, code, mcp);
            if (verified.mcpPreapproval) preset = { privateKeyPem, preapproval: verified.mcpPreapproval };
            ({ user } = await finishDeviceLogin(relayUrl, pendingChallenge, deviceId));
          } catch (error) {
            // The code may already have been entered on the page the mail links to: then the device code is approved and a token is waiting.
            try { ({ user } = await finishDeviceLogin(relayUrl, { ...pendingChallenge, expiresIn: 1 }, deviceId)); stdout.write("This sign-in was already confirmed through the email link.\n"); }
            catch { throw error; }
          }
          await deletePendingEmailChallenge(relayUrl);
          stdout.write(`Logged in as ${user.email}.\n`);
          if (pendingChallenge.install) stdout.write(`This code also confirmed installing ${pendingChallenge.install.name}${pendingChallenge.install.gift ? " and claiming its gift" : ""}. Run the same install command again; it needs no other confirmation.\n`);
          if (linkOnAtLogin && preset && linkRequest) {
            // Same as `frely link on`, run here on this computer: it also lifts a local lock (`false`) because the user asked for it on this computer.
            await setLinkOnPending(true);
            try {
              await setRemoteLock(false);
              const authorization = await startMcp({ workspace: linkRequest.workspace, days: String(linkRequest.days), preset, notify: (message) => { if (!quiet) process.stderr.write(message); } });
              stdout.write(quiet ? `Remote control is on until ${authorization.grant.expiresAt}.\n` : `Remote control is on until ${authorization.grant.expiresAt}.\nMCP URL: ${authorization.mcpUrl}\n`);
            } finally { await setLinkOnPending(false); }
          } else {
            if (linkOnAtLogin) stdout.write("Remote control was not turned on: the code was already confirmed through the email link. Run `frely link on` on this computer.\n");
            await installStandbyService();
          }
          // One step for agents: sign in, standby (remote control stays `null` until the owner turns it on) and the frely Skill.
          if (loginHost) {
            const entry = await installEntrySkill({ host: skillHost(loginHost), scope: "global" });
            stdout.write(quiet ? `Skill: frely at ${entry.path}. Restart or reload the agent session so it rescans Skills.\n` : `Skill: frely\nPath: ${entry.path}\n${linkLines(entry.links)}Restart or reload the agent session so it rescans Skills.\n`);
          }
          if (!quiet && !linkOnAtLogin) stdout.write("Run `frely link on` on the computer you want to control, then connect your MCP client with OAuth.\n");
        } catch (error) {
          stdout.write(`Verification failed: ${error instanceof Error ? error.message : String(error)}\n`);
          process.exitCode = 1;
        }
        return;
      }

      // Installers and agents run `login --email` on every install. When this computer is already signed in to that account with a working
      // login, a second login only adds another refresh-token family to keep in step, so it is skipped.
      if (!invite && !args.includes("--force")) {
        const current = await inspectAuth().catch(() => null);
        if (current?.user?.email && current.user.email.toLowerCase() === email!.toLowerCase() && normalizeRelayUrl(current.relayUrl) === relayUrl
          && await requireLogin().then(() => true, () => false)) {
          if (json) stdout.write(JSON.stringify({ state: "signed_in", email: current.user.email, alreadySignedIn: true }, null, 2) + "\n");
          else stdout.write(`Already signed in as ${current.user.email} on this computer; no code was sent and none is needed. Run the same command with --force to sign in again.\n`);
          return;
        }
      }
      try {
        const wait = !args.includes("--no-wait");
        const { challenge } = await startOrResumeEmailLogin(relayUrl, email!, invite);

        if (json) {
          stdout.write(JSON.stringify({
            state: "code_sent",
            email: challenge.email,
            expiresIn: challenge.expiresIn,
            challengeId: challenge.challengeId,
            ...(challenge.reference ? { reference: challenge.reference } : {}),
          }, null, 2) + "\n");
        } else {
          if (quiet) stdout.write(`Code sent to ${challenge.email}${challenge.reference ? ` (mail reference ${challenge.reference})` : ""}. Ask the user for the 6 digits, then run: frely login --code <code> --host <your host: claude-code, codex, pi or generic>${wait ? " (this command waits up to 10 minutes first)" : ""}\n`);
          else stdout.write(`Verification code sent to ${challenge.email}\n`);
          if (!quiet && challenge.reference) stdout.write(`Mail reference: ${challenge.reference} (use the newest mail with this reference; enter only the 6 digits)\n`);
          if (!quiet) stdout.write(`Expires in: ${challenge.expiresIn} seconds\n`);
          if (!quiet) stdout.write(wait ? "Click the link in the email, or run: frely login --code <code>. Waiting for up to 10 minutes...\n" : `Run: frely login --code <code>\n`);
        }
        if (wait) {
          try {
            const { user } = await waitEmailDeviceLogin(relayUrl, challenge);
            stdout.write(`Logged in as ${user.email}.\n`);
            await installStandbyService();
          } catch (error) {
            if (!(error instanceof EmailLoginTimeout)) throw error;
            stdout.write(`${error.message}\n`);
            process.exitCode = 3;
          }
        }
      } catch (error) {
        stdout.write(`Failed to send verification code: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 1;
      }
      return;
    }

    if (args.includes("--if-needed")) {
      const saved = await readConfig();
      relay ??= saved?.relayUrl;
      const existing = saved?.relayUrl === normalizeRelayUrl(relay) ? await requireLogin().catch((error: unknown) => {
        if (!(error instanceof Error && /Run `frely login`/u.test(error.message))) throw error;
        return null;
      }) : null;
      if (existing) {
        stdout.write(`Already signed in as ${existing.user.email}.\n`);
        return;
      }
    }

    const result = await loginDevice(relay, ({ verificationPage, userCode }) => {
      stdout.write(`Device code: ${formatApprovalCode(userCode)}\n`);
      stdout.write(`On a device signed in to Frely, open ${verificationPage} and enter the code.\n`);
      stdout.write("Waiting for approval...\n");
      stdout.write("If interrupted, run `frely login --wait` to resume before the code expires.\n");
    }, { openBrowser, ...(pairingCode ? { beforeNotify: (details) => registerPrefilledDevicePairing(details, pairingCode) } : {}) });
    const user = result.user;
    stdout.write(`Logged in as ${user.email}.\n`);
    await installStandbyService();
    if (!("sessionBound" in result) || !result.sessionBound) {
      stdout.write("Your server version is older and does not support logging out per device yet.\n");
    }
    stdout.write("Run `frely link on --workspace <path>` on the computer you want to control, then connect your MCP client with OAuth.\n");
    return;
  }

  if (command === "logout") {
    await stopMcpService().catch(() => undefined);
    // Reconnecting no longer needs the login, so the server-side MCP authorization must go with it.
    const mcpRevoked = await revokeMcpAuthorization().then(() => true, () => false);
    // Cloud credentials are keyed by the signed-in account, so revoke them before removing the login.
    // This machine's FreyMCP connection goes with the login: logout revokes the refresh token with this
    // machine's binding, which disconnects the connection server-side.
    const cloudRevoked = await logoutCloud().then(() => true, () => false);
    await logout();
    stdout.write("Frely login removed and MCP background service stopped.\n");
    if (!mcpRevoked) process.stderr.write("MCP authorization revocation was not confirmed; revoke it in Frely account settings if needed.\n");
    if (!cloudRevoked) process.stderr.write("Cloud authorization revocation was not confirmed; revoke it in Frely account settings if needed.\n");
    return;
  }

  if (command === "service") {
    // Everything this computer shares: services (mcp, a2a, model), a temporary web link (--type http) and a shared task (--type task).
    const action = args[1];
    if (action === "share" && option(args, "--type") === "http") {
      const port = option(args, "--port");
      if (port === undefined) throw new Error(`Usage: ${shareUsage()}`);
      const rest = args.slice(2).filter((arg, index, all) => !(arg === "--type" || all[index - 1] === "--type" || arg === "--port" || all[index - 1] === "--port"));
      if (rest.includes("--browser-approval")) {
        if (rest.filter(arg=>arg==="--browser-approval").length!==1) throw new Error("Specify --browser-approval once.");
        const selection=parseShareArguments([port,...rest.filter(arg=>arg!=="--browser-approval")]);
        if(selection.background||selection.rewriteHost||selection.folderVisibility!==undefined||selection.label!==undefined)
          throw new Error("Browser approval is owner-only and does not accept --visibility, --label, --rewrite-host or --background.");
        if(selection.ttlHours!==undefined&&selection.ttlHours>24) throw new Error("A --browser-approval preview lasts at most 24 hours.");
        const result=await requestOwnerHttpPreview({port:selection.port,
          ...(selection.ttlHours!==undefined?{ttlSeconds:Math.round(selection.ttlHours*3600)}:{})});
        stdout.write(selection.json?`${JSON.stringify(result)}\n`:
          `Approve this private port preview in your signed-in browser:\n  ${result.approvalUrl}\nOpen the forwarding link on that page when it is ready.\n`);
        return;
      }
      if (rest.includes("--background")) {
        process.exitCode = await runBackgroundShare(parseShareArguments([port, ...rest]), { control: accountShareControl, probe: probeLoopback, installDaemon: async () => { await installDeviceRelayService(); }, write: (text) => { stdout.write(text); } });
        return;
      }
      process.exitCode = await runShareCommand([port, ...rest], { write: (text) => { stdout.write(text); }, interactive: Boolean(stdin.isTTY && stdout.isTTY) });
      return;
    }
    if (action === "share" && option(args, "--type") === "folder") {
      const rest = args.slice(2).filter((arg, index, all) => !(arg === "--type" || all[index - 1] === "--type"));
      if (rest.includes("--background")) {
        process.exitCode = await runBackgroundShare(parseFolderShareArguments(rest), { control: accountShareControl, probe: probeLoopback, installDaemon: async () => { await installDeviceRelayService(); }, write: (text) => { stdout.write(text); } });
        return;
      }
      process.exitCode = await runShareCommand(rest, { write: (text) => { stdout.write(text); }, interactive: Boolean(stdin.isTTY && stdout.isTTY) }, "folder");
      return;
    }
    if (action === "share" && option(args, "--type") === "task") {
      const rest = args.slice(2).filter((arg, index, all) => !(arg === "--type" || all[index - 1] === "--type"));
      process.exitCode = await shareTaskCommand(rest, { out: (text) => { stdout.write(text); }, err: (text) => { process.stderr.write(text); }, interactive: Boolean(process.stdin.isTTY && process.stderr.isTTY) });
      return;
    }
    if ((action === "stop" || action === "remove") && args[2] !== undefined && !args[2].startsWith("-")) {
      // A shared task is a service too: stopping its service stops the sharing.
      const shared = (await listLocalServices()).find((service) => service.label === args[2] || service.serviceShareId === args[2]);
      const share = shared ? (await listTaskShares()).find((item) => item.serviceShareId === shared.serviceShareId) : undefined;
      if (share) await unshareTask(share.name);
    }
    if (action === undefined || action === "help" || action === "--help") {
      stdout.write(`Usage:\n  ${serviceUsage().split("\n").join("\n  ")}\n  frely service share --type http --port <n> [--ttl <hours>|<days>d] [--visibility self|team|link] [--label <text>] [--rewrite-host] [--background] [--json]\n  frely service share --type http --port <n> --browser-approval [--ttl <hours>] [--json]\n  ${folderShareUsage()}\n  frely service share --type task <name> [--workspace none|read|worktree] [--description <text>] [--charge-my-credit]\n`);
      return;
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      process.exitCode = await runServiceCommand(args.slice(1), { write: (text) => { stdout.write(text); } }, serviceDeps(controller.signal));
    } finally { process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); }
    return;
  }

  if (command === "doctor") {
    const area = args[1] !== undefined && !args[1].startsWith("-") ? args[1] : undefined;
    const json = args.includes("--json");
    if (area === "computer") {
      if (args[2] === "locked-use") { stdout.write(await runLockedUseCommand(args.slice(3))); return; }
      if (process.platform !== "darwin") {
        if (args.includes("--guide")) throw new Error("--guide is available on macOS only.");
        stdout.write(await runComputerCommand(["doctor", ...args.slice(2)]));
        return;
      }
      let guideInput: ReturnType<typeof createInterface> | undefined;
      try {
        await runMacComputerDoctor(args.slice(2), {
          isTerminal: Boolean(stdin.isTTY && stdout.isTTY),
          write: text => { stdout.write(text); },
          question: prompt => (guideInput ??= createInterface({ input: stdin, output: stdout })).question(prompt),
        });
      } finally { guideInput?.close(); }
      return;
    }
    if (area === "agent") {
      const value = await agentDoctor(args[2] !== undefined && !args[2].startsWith("-") ? args[2] : undefined);
      stdout.write(json ? `${JSON.stringify(value, null, 2)}\n` : formatAgentDoctor(value));
      if (!value.ok) process.exitCode = 1;
      return;
    }
    if (area !== undefined) throw new Error(`Unknown doctor area ${JSON.stringify(area)}. Use frely doctor, frely doctor computer or frely doctor agent [<id>].`);
    const value = await doctor({ verbose: args.includes("-v") || args.includes("--verbose") });
    if (json) stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    else stdout.write(formatDoctor(value));
    if (!value.ok) process.exitCode = 1;
    return;
  }

  if (command === "provider" && args[1] === undefined) { stdout.write(subcommandUsage("provider")); return; }
  if (command === "provider" && args[1] === "add") {
    // Registers a model endpoint for this computer's own tasks only: nothing is created on Frely's servers.
    const driver = args[2] ?? "openai-compatible";
    if (driver !== "ollama" && driver !== "openai-compatible") throw new Error("Provider driver must be `ollama` or `openai-compatible`.");
    const models = option(args, "--models")?.split(",").map((value) => value.trim()).filter(Boolean);
    const key = args.includes("--key-stdin") ? await readStdinSecret(8192) : undefined;
    const url = option(args, "--url");
    const name = option(args, "--name");
    const maxConcurrent = option(args, "--max-concurrent");
    const binding = await registerLocalOnlyProvider({ driver, ...(url ? { url } : {}), ...(models ? { models } : {}), ...(name ? { name } : {}), ...(key ? { key } : {}), ...(maxConcurrent ? { maxConcurrent: Number(maxConcurrent) } : {}) }, providerIo());
    stdout.write(`Registered ${binding.providerId} (${binding.name}) at ${binding.baseUrl}\nModels: ${binding.models.join(", ")}\nIt is used by tasks on this computer only (frely task local add --model <name>); it is not shared and takes no Provider slot.\n`);
    return;
  }

  if (command === "provider" && args[1] === "remove") {
    if (!args[2]) throw new Error("Usage: frely provider remove <id>");
    await removeLocalOnlyProvider(args[2]);
    stdout.write(`Removed ${args[2]}.\n`);
    return;
  }

  if (command === "provider" && args[1] === "key") {
    if (!args[2] || !(args.includes("--key-stdin") || args.includes("--clear"))) throw new Error("Usage: frely provider key <id> --key-stdin | --clear");
    await setProviderKey(args[2], args.includes("--clear") ? undefined : await readStdinSecret(8192));
    stdout.write(args.includes("--clear") ? "The upstream key was removed.\n" : "The upstream key was saved in this computer's secure storage.\n");
    return;
  }

  if (command === "provider" && args[1] === "list") {
    const providers = await listLocalProviders();
    const row = (provider: (typeof providers)[number]) => ({ ...provider, where: provider.localOnly ? "this computer only" : provider.pending ? "pending" : "shared" });
    if (args.includes("--json")) stdout.write(`${JSON.stringify({ providers: providers.map(row) }, null, 2)}\n`);
    else if (providers.length === 0) stdout.write("No local Providers are configured on this device.\n");
    else for (const provider of providers) stdout.write(`${provider.providerId}  ${provider.driver}  ${provider.name}  ${provider.baseUrl}  ${provider.models.join(", ")}  [${row(provider).where}${provider.hasKey ? ", key" : ""}]${provider.pending ? "  (pending: run frely service share model)" : ""}\n`);
    return;
  }

  if (command === "app" && args[1] === undefined) { stdout.write(subcommandUsage("app")); return; }
  if (command === "link" && args[1] === "desktop") {
    stdout.write(await runDesktopCommand(args.slice(2)));
    return;
  }
  if (command === "link" && args[1] === "computer") {
    if (args[2] === "mcp") { await runComputerMcpServer(); return; }
    stdout.write(await runComputerCommand(args.slice(2)));
    return;
  }

  if (command === "app" && args[1] === "install") {
    const result = await installApp({ log: (message) => stdout.write(`${message}\n`) }, { force: args.includes("--force") });
    if (args.includes("--json")) stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (command === "app" && args[1] === "open") {
    await openApp({ log: (message) => stdout.write(`${message}\n`) }, { window: args.includes("--window") });
    return;
  }

  if (command === "app" && args[1] === "status") {
    const status = await appInstallStatus({ log: () => {} });
    const value = { installed: status.installed, ...(status.path ? { path: status.path } : {}), ...(status.version ? { version: status.version } : {}), running: status.running, managedBy: status.managedBy };
    if (args.includes("--json")) stdout.write(`${JSON.stringify(value)}\n`);
    else if (!status.installed) stdout.write("Frely App is not installed. The App project is paused; the CLI does not install or launch it.\n");
    else stdout.write(`Frely App ${status.version ? `v${status.version} ` : ""}at ${status.path}\nState: ${status.running ? "running" : "not running"} (managed by ${status.managedBy})\n`);
    return;
  }

  if (command === "app" && args[1] === "update") {
    const result = await updateApp({ log: (message) => stdout.write(`${message}\n`) });
    if (args.includes("--json")) stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (command === "app" && args[1] === "uninstall") {
    await uninstallApp({ log: (message) => stdout.write(`${message}\n`) });
    return;
  }

  if (command === "mcp" && args[1] === "serve") {
    const serviceConfigHome = option(args, "--service-config-home");
    const serviceCredentialStore = option(args, "--service-credential-store");
    if (serviceConfigHome) process.env.XDG_CONFIG_HOME = resolve(serviceConfigHome);
    if (serviceConfigHome) await migrateRelayRestartPolicy().catch((error) => process.stderr.write(`Service policy update failed: ${String(error)}\n`));
    if (serviceConfigHome) await trimServiceLog().catch(() => undefined);
    if (serviceCredentialStore) process.env.FRELY_CREDENTIAL_STORE = serviceCredentialStore;
    // The daemon serves on the device MCP authorization, a separate credential from the account
    // login: a login that can no longer be renewed (reauthorization_required) or checked must not
    // keep the service down. Only a computer with no enrollment at all needs the login to start.
    await requireLogin().catch(async (error: unknown) => {
      if (!(await storedDevice().catch(() => null)) && !(await inspectMcpMetadata().catch(() => null))) throw error;
      process.stderr.write(`Warning: ${error instanceof Error ? error.message : String(error)} Device MCP keeps working on its own authorization.\n`);
    });
    // One relay per device key: a second one would make the relay close the first (4409) and the two would take turns cancelling each other.
    const releaseInstance = await acquireRelayInstanceLock({ entry: IS_STANDALONE ? process.execPath : process.argv[1] ?? "unknown", version: VERSION });
    // `--standby` is the background service of a computer that is not (yet) controlled: it serves local Providers only until the owner turns
    // remote control on, then restarts in full mode. It stays provider-only while the local lock is set (`frely link off`).
    const standby = args.includes("--standby");
    const localLease = standby ? await inspectMcpMetadata().catch(() => null) : null;
    const standbyIdle = standby && ((await remoteLocked()) || !localLease || grantInactive(localLease));
    const providerOnly = args.includes("--provider-only") || standbyIdle;
    // Without --workspace (a service re-registered by hand, Windows after a reboot) use the workspace the device MCP grant is bound to; a different directory never matches the grant and would leave remote execution disabled.
    const grantWorkspace = providerOnly || option(args, "--workspace") ? undefined : (await inspectMcpMetadata().catch(() => null))?.grant.workspace;
    const workspace = providerOnly ? undefined : resolve(option(args, "--workspace") || grantWorkspace || process.cwd());
    const nodeLog = (message: string) => process.stderr.write(`${message}\n`);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    // Covers managed services updated by an older CLI and the Windows pending-swap path.
    if (serviceConfigHome) {
      void upgradeManagedOcu({ oncePerCli: VERSION, signal: controller.signal }).catch(() => undefined);
      void cleanupDesktopHelper().catch(() => undefined);
    }
    // Device-local MCP servers are only served with device MCP, never for a provider-only relay.
    // The Frely App is paused: its headless Pi Node is NOT launched by default
    // (install/`link on` must not install or start the App). Opt in explicitly
    // with FRELY_APP_PI_NODE=1; then its thread tools are the local MCP "frely-app".
    let localMcp: LocalMcpHub | undefined;
    const piNode = providerOnly || !piNodeEnabled() ? undefined : new PiNodeSupervisor({ log: nodeLog, onChange: () => { void localMcp?.refresh().catch(() => undefined); } });
    if (!providerOnly && !piNode) nodeLog("Frely App Pi Node: off (App paused; the CLI does not install or launch it). Set FRELY_APP_PI_NODE=1 to opt in.");
    if (!providerOnly) {
      localMcp = new LocalMcpHub({
        log: nodeLog,
        loadManual: async () => {
          const manual = await loadManualEntries();
          const entry = piNode?.localMcpEntry();
          return entry ? [...manual.filter((item) => item.name !== entry.name), entry] : manual;
        },
      });
    }
    localMcp?.start();
    piNode?.start();
    // Device-local Agent Skills are only served with device MCP, never for a provider-only relay. The hub is
    // stateless (it scans on demand), so there is nothing to start or close.
    const localSkill = providerOnly ? undefined : new LocalSkillHub({ log: nodeLog });
    // Standby waits for the web to turn remote control on; full mode waits for the web to turn it off. Both restart the service.
    void watchLinkClaim({ signal: controller.signal, log: nodeLog, onClaimed: stop, onLocked: stop });
    // Services saved with `frely service share --background` stay connected for as long as the daemon runs.
    const services = superviseServices({ signal: controller.signal, log: nodeLog }).catch((error) => nodeLog(`Services stopped: ${error instanceof Error ? error.message : String(error)}`));
    // Web-page shares approved with `frely service share --type http --background`: frpc runs here, outside the command sandbox, until the link expires.
    const pageShares = supervisePageShares({ signal: controller.signal, log: nodeLog }).catch((error) => nodeLog(`Page shares stopped: ${error instanceof Error ? error.message : String(error)}`));
    // The unified port_share tool (capability portShare:3): agent http/folder/MCP/A2A shares wait for the owner's approval in the background, and a restart resumes them; owner http/folder shares land the grant the relay minted after the web confirmation (or wait the same way), and owner list/stop serve the share management view. A relay that only knows portShare:2 must not send owner http/folder confirmations or expect agent MCP/A2A registration; this daemon on an older relay fails those approvals closed instead of registering or creating a grant with its bearer credential.
    const localModels = createLocalModelsHub();
    const portShare = createPortShareHub({ models: localModels, log: nodeLog });
    if (!providerOnly) void portShare.resumePending(controller.signal, nodeLog).catch((error) => nodeLog(`Pending port shares: ${error instanceof Error ? error.message : String(error)}`));
    // Model endpoints authorized with `frely model serve`: each listens on 127.0.0.1 and adds its own key, until `frely model stop`.
    const modelEndpoints = superviseModelEndpoints({ signal: controller.signal, log: nodeLog }).catch((error) => nodeLog(`Model endpoints stopped: ${error instanceof Error ? error.message : String(error)}`));
    // Scheduled tasks (`frely task local add --cron`): the clock lives here; each run is a detached worker that does not depend on this connection.
    const taskShares = providerOnly ? Promise.resolve() : superviseTaskShares({ signal: controller.signal, log: nodeLog }).catch((error) => nodeLog(`Shared tasks stopped: ${error instanceof Error ? error.message : String(error)}`));
    const tasks = providerOnly ? Promise.resolve() : superviseTasks({ signal: controller.signal, log: nodeLog }).catch((error) => nodeLog(`Tasks stopped: ${error instanceof Error ? error.message : String(error)}`));
    const reminders = providerOnly ? Promise.resolve() : superviseReminders({ signal: controller.signal, log: nodeLog, call: callCloudTool }).catch((error) => nodeLog(`Reminders stopped: ${error instanceof Error ? error.message : String(error)}`));
    try {
      const capabilities = async () => {
        const install = await readAppInstall().then((value) => value, () => null);
        await localMcp?.ensureFresh(5 * 60_000).catch(() => undefined);
        const report: Record<string, unknown> = {
          app: { ...(install ? { installed: true, version: install.appVersion } : { installed: false }) },
          sandbox: detectSandboxBackend(),
          // Lets the web console show an Upgrade button for this computer; `status` is the last result of such a request.
          upgrade: { supported: ["standalone", "npm", "bun"].includes((await inspectInstall().catch(() => ({ method: "unknown" }))).method), version: VERSION, status: upgradeStatus() },
          // The relay keeps a caller waiting after a disconnect when results can arrive on the next connection.
          resumable: true,
          // Which process this is: when two processes share one device key the relay logs both (pid, version, hashed program path).
          instance: { pid: process.pid, version: VERSION, entry: createHash("sha256").update(IS_STANDALONE ? process.execPath : process.argv[1] ?? "").digest("hex").slice(0, 16) },
          ...(providerOnly ? { workspaces: [] } : await reportedWorkspaceInfo(workspace).then((info) => ({ workspaces: info.workspaces, workspacesTruncated: info.truncated, workspaceManage: 1, portShare: 3, deviceAdmin: 1, localTask: 1, ...(takeoverAvailable() ? { browserTakeover: 1 } : {}) }))),
          ...(localMcp ? { localMcp: localMcp.capabilities() } : {}),
          // The local tasks (names, schedules, last runs; never commands or output) for the web Tasks page.
          ...(providerOnly ? {} : { localTasks: await localTasksReport().catch(() => []) }),
        };
        if (localSkill) {
          // Presence names for routing (localSkill:1, localSkills, localProjectSkills) plus the meta index
          // (localSkillMeta: name, description, device-global|device-project scope, workspace) the relay
          // merges with Frely-configured skills. The relay drops a capability report over 4 KB whole, so
          // the fields are fitted into whatever room the rest of the report leaves, deterministically:
          // meta descriptions shorten, then meta entries drop (localSkillMetaTruncated), and only then
          // names drop (localSkillsTruncated), exactly as before meta existed.
          const workspaces = Array.isArray(report.workspaces) ? report.workspaces.filter((root): root is string => typeof root === "string") : [];
          const names = await localSkill.capabilityNames(workspaces).catch(() => ({ localSkills: [], localProjectSkills: {}, localSkillMeta: [] }));
          const budget = 4096 - Buffer.byteLength(JSON.stringify(report)) - 1;
          // No room even for the marker: leave the fields out rather than push the whole report over.
          if (budget >= 96) Object.assign(report, fitLocalSkillCapabilities(names, budget));
        }
        return report;
      };
      await serveDeviceRelay({ ...(workspace ? { workspace } : {}), ...(localMcp ? { localMcp } : {}), ...(localSkill ? { localSkill } : {}), ...(providerOnly ? {} : { localModels, portShare, ...(takeoverAvailable() ? { browserTakeover: createBrowserTakeoverHub() } : {}) }), capabilities, managedService: Boolean(serviceConfigHome), restartForUpdate: stop, restartForStuck: () => { process.exitCode = SERVICE_STUCK_EXIT_CODE; stop(); }, signal: controller.signal, log: (message) => process.stderr.write(`${message}\n`) });
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      controller.abort();
      // A cleanup step that never settles must not keep the old process alive: the supervisor (systemd Restart=always,
      // launchd KeepAlive) only starts the new version once this process has exited.
      const cleanup = (async () => {
        await services;
        await pageShares;
        await modelEndpoints;
        await tasks;
        await reminders;
        await taskShares;
        await piNode?.stop(); // the node keeps running; a restarted service adopts it
        await localMcp?.close();
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([cleanup.then(() => true, () => true), new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), RELAY_SHUTDOWN_LIMIT_MS); })]);
      clearTimeout(timer);
      if (!settled) nodeLog(`Shutdown cleanup did not finish within ${RELAY_SHUTDOWN_LIMIT_MS / 1000} s; exiting anyway.`);
      releaseInstance();
    }
    // Timers and sockets left by any subsystem would otherwise keep the event loop, and with it the old version, running.
    process.exit(process.exitCode ?? 0);
  }
  if (command === "link" && args[1] === "local") {
    if (args[2] === undefined) { stdout.write(subcommandUsage("link.local")); return; }
    await runLocalMcpCommand({ args, write: (text) => { stdout.write(text); } });
    return;
  }
  if (command === "link" && args[1] === "workspace") {
    if (args[2] === undefined) { stdout.write(subcommandUsage("link.workspace")); return; }
    const metadata = await inspectMcpMetadataOrQuarantine((message) => { process.stderr.write(message); });
    const deviceId = metadata?.grant.deviceId;
    // A change to what AI clients can reach is confirmed by the owner first: the same approval (a code on the web console) every other account write uses.
    // It names this computer, the operation and the path; the change runs here only after it is approved, and fails closed when it is not.
    // callCloudToolAwaiting prints the link and code itself (once, whatever the approval is for); this only opens the page.
    const announce = (approval: Approval) => { openVerificationUrl(approval.url); };
    await runWorkspaceCommand({ args, primary: metadata?.grant.workspace ?? null, write: (text) => { stdout.write(text); },
      confirm: async ({ action, path }) => {
        if (!deviceId) throw new Error("MCP is not enabled. Run frely link on.");
        try { await callCloudToolAwaiting("devices.confirm_workspace_change", { deviceId, action, path }, undefined, announce); }
        catch (error) {
          if (error instanceof CloudToolError && error.code === "tool_unavailable_or_forbidden") throw new Error("Frely cannot confirm workspace changes yet. Update Frely CLI with frely self update, or sign in again, and try again.");
          throw error;
        }
      } });
    return;
  }

  if (command === "link" && args[1] === "on") {
    // Turning remote control back on is the one way out of `false`: it has to happen here, on this computer.
    for (const note of otherInstallNotes(await otherInstalls().catch(() => []))) process.stderr.write(`${note}\n`);
    await setLinkOnPending(true);
    try {
    const pairingCode = option(args, "--pairing-code");
    if (args.includes("--pairing-code") && (!pairingCode || pairingCode.startsWith("--"))) throw new Error("--pairing-code needs a code.");
    if (process.env.FRELY_INSTALL_TOKEN) process.stderr.write("Install tokens are retired. Continue with device pairing instead.\n");
    delete process.env.FRELY_INSTALL_TOKEN;
    if (!pairingCode) await setRemoteLock(false);
    let workspace = option(args, "--workspace");
    let days = option(args, "--days");
    // --no-browser applies to both the sign-in and the MCP approval page: only the links are printed.
    if (args.includes("--no-browser")) process.env.FRELY_NO_BROWSER = "1";
    const notify = (message: string) => { process.stderr.write(message); };
    const login = await mcpStartLogin({ ...(pairingCode ? { pairingCode } : {}), ...(workspace ? { workspace } : {}), ...(days ? { days } : {}), notify });
    if (pairingCode) await setRemoteLock(false);
    workspace = login.workspace ?? workspace;
    days = login.days ?? days;
    const authorization = await startMcp({ ...(workspace ? { workspace } : {}), ...(days ? { days } : {}), ...(login.preset ? { preset: login.preset } : {}), notify });
    if (login.preset) process.stderr.write("This computer now appears in your FrelyMCP device list (list_devices).\n");
    process.stderr.write("Note: Frely App is paused; link on does not install or launch it (its Pi Node stays off unless FRELY_APP_PI_NODE=1).\n");
    if (activeDataDir()) process.stderr.write(`No background service with --data-dir. Keep the device online with: frely --data-dir ${activeDataDir()} mcp serve\n`);
    const value = { deviceId: authorization.grant.deviceId, mcpUrl: authorization.mcpUrl, transport: "http", authentication: "oauth", workspace: authorization.grant.workspace, expiresAt: authorization.grant.expiresAt };
    if (args.includes("--json")) stdout.write(`${JSON.stringify(value)}\n`);
    else stdout.write(`${authorization.mcpUrl}\n`);
    return;
    } finally { await setLinkOnPending(false); }
  }
  if (command === "link" && args[1] === "status") {
    const metadata = await inspectMcpMetadataOrQuarantine((message) => { process.stderr.write(message); });
    const service = await serviceStatus();
    const expired = metadata ? grantInactive(metadata) : false;
    const state = remoteState({ locked: await remoteLocked(), authorized: Boolean(metadata) && !expired });
    const running = service.detached ? "running (background process, not restarted after reboot)" : "running";
    const value = { state, configured: Boolean(metadata), service: { installed: service.installed, running: service.active }, ...(metadata ? { mcpUrl: metadata.mcpResource, workspace: metadata.grant.workspace, expiresAt: metadata.grant.expiresAt, expired } : {}) };
    if (args.includes("--json")) stdout.write(`${JSON.stringify(value)}\n`);
    else {
      const serviceLine = `Service: ${service.active ? running : service.installed ? "stopped (run frely link on)" : "not installed"}\n`;
      if (state === "false") stdout.write(`Remote control: off (locked on this computer). Only \`frely link on\` here can turn it on again; the web page cannot.\n${serviceLine}`);
      else if (!metadata) stdout.write(`Remote control: not enabled (default). Turn it on from the Frely web page after two-step verification, or run frely link on.\n${serviceLine}`);
      else stdout.write(`Remote control: ${expired ? "expired or inactive (run frely link on to renew)" : `on until ${metadata.grant.expiresAt}`}\nMCP URL: ${metadata.mcpResource}\nWorkspace: ${metadata.grant.workspace}\n${serviceLine}`);
    }
    return;
  }
  // Internal, for update scripts: stop the installed service before an update and start it again after, never prompting for approval.
  if (command === "mcp" && args[1] === "service" && args[2] === "adopt") {
    // Official standalone installers invoke this command in the new executable.
    await upgradeManagedOcu({ oncePerCli: VERSION }).catch(() => undefined);
    await cleanupDesktopHelper().catch(() => undefined);
    stdout.write(`${await adoptMcpService()}\n`);
    return;
  }
  if (command === "mcp" && args[1] === "service" && args[2] === "stop") { const service = await stopMcpService(); stdout.write(`Frely background service ${service.active ? "still active" : "stopped"}.\n`); return; }
  if (command === "mcp" && args[1] === "service" && args[2] === "start") { const service = await startMcpService(); stdout.write(`Frely background service ${service.active ? "started" : "not active"}.\n`); return; }

  if (command === "link" && args[1] === "off") {
    // The local lock comes first: even if the revoke below cannot reach Frely, this computer already refuses remote control.
    await setRemoteLock(true);
    await lockLinkOnServer((message) => { process.stderr.write(message); });
    if ((await listLocalProviders()).length > 0 || (await listLocalServices().catch(() => [])).some((service) => service.background)) {
      await installDeviceRelayService(undefined, { standby: true });
      stdout.write("Remote control is off and locked on this computer; only `frely link on` here can turn it on again. The background service keeps running for local Providers and services.\n");
    } else {
      await uninstallMcpService();
      stdout.write("Remote control is off and locked on this computer; only `frely link on` here can turn it on again. The background service is uninstalled.\n");
    }
    return;
  }

  if (command === "mcp" && args[1] === "stdio") {
    const workspace = resolve(option(args, "--workspace") || process.cwd());
    const authorization = await requireMcpAuthorization(workspace);
    const lease = new McpLease(authorization.grant.id, Date.parse(authorization.grant.expiresAt!));
    await startStdioMcp(workspace, { assertAuthorized: () => lease.assert(), signal: lease.controller.signal, localSkill: new LocalSkillHub() });
    const verify = setInterval(() => { void requireMcpAuthorization(workspace).catch(() => lease.close()); }, 5000);
    verify.unref?.();
    lease.controller.signal.addEventListener("abort", () => clearInterval(verify), { once: true });
    return;
  }

  if (command === "provider" || command === "app") throw new Error(`Unknown ${command} command.\n${subcommandUsage(command)}`);
  usage();
  process.exitCode = 2;
}

const RUN_USAGE = "Usage: frely item call <username/name> (--input <text>|--input-stdin) [--read [<dir>] [--read-max-bytes <n>] [--read-max-rounds <n>]] [--progress-summary|--no-progress-summary] [--json]";

/** `--read [<dir>]`: let the Agent read files of a directory (default: the git root of the current directory) through read-only tools that run here. */
async function readOptions(args: string[]): Promise<{ root: string; limits: { totalBytes: number; maxRounds: number } } | undefined> {
  const index = args.indexOf("--read");
  if (index < 0) return undefined;
  const next = args[index + 1];
  const dir = next !== undefined && !next.startsWith("-") ? resolve(next) : await defaultReadRoot(process.cwd());
  const limit = (name: string, max: number): number => {
    const raw = option(args, name);
    if (raw === undefined) return max;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} must be an integer from 1 to ${max}.`);
    return value;
  };
  return { root: dir, limits: { totalBytes: limit("--read-max-bytes", DEFAULT_READ_LIMITS.totalBytes), maxRounds: limit("--read-max-rounds", DEFAULT_READ_LIMITS.maxRounds) } };
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value.`);
  return value;
}

function skillHost(value: string): SkillHost {
  if ((SKILL_HOSTS as readonly string[]).includes(value)) return value as SkillHost;
  throw new Error(`--host must be ${SKILL_HOSTS.join(", ")}.`);
}

function skillScope(value: string): SkillScope {
  if (value === "global" || value === "project") return value;
  throw new Error("--scope must be global or project.");
}

async function readInputFile(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || info.size > 512 * 1024) throw new Error("--input must be a file of at most 512 KiB.");
  return readFile(path, "utf8");
}

/** Adds the entries to the file's `mcpServers`, keeping everything else; the file is created readable only by its owner. */
async function mergeMcpServers(path: string, servers: Record<string, unknown>): Promise<void> {
  let current: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    current = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`${path} is not a JSON object; left unchanged.`);
  }
  const existing = current.mcpServers !== null && typeof current.mcpServers === "object" && !Array.isArray(current.mcpServers) ? current.mcpServers as Record<string, unknown> : {};
  await writeFile(path, `${JSON.stringify({ ...current, mcpServers: { ...existing, ...servers } }, null, 2)}\n`, { mode: 0o600 });
  await chmod(path, 0o600);
}

async function readStdinText(maxBytes: number): Promise<string> {
  let value = "";
  for await (const chunk of stdin) {
    value += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
    if (Buffer.byteLength(value, "utf8") > maxBytes) throw new Error(`stdin exceeds ${maxBytes} bytes.`);
  }
  return value;
}

async function readStdinSecret(maxBytes: number): Promise<string> {
  const value = await readStdinText(maxBytes);
  return value.replace(/\r?\n$/u, "");
}

function usage(): void {
  stdout.write(cliUsage());
}

main().catch(async (error) => {
  // A device-side install that failed after claiming its intent says so on the server too,
  // with the concrete reason, so the product page shows the same next step (DESIGN §12).
  if (pendingIntent !== null) {
    const code = pendingIntent.code;
    pendingIntent = null;
    await reportInstallIntent(callCloudTool, { code, status: "failed", reason: intentFailureReason(error) }).catch(() => false);
  }
  const message = error instanceof Error ? error.message : String(error);
  const jsonMode = process.argv.includes("--json");
  const command = process.argv[2];
  if (error instanceof ApprovalRequiredError) {
    // The approval as separate fields, never joined to other text: a host reads the link and the code from here.
    if (jsonMode) process.stdout.write(`${JSON.stringify({ ok: false, error: { code: error.code, message: "The owner has not approved this yet." }, approval: error.approval })}\n`);
    else process.stderr.write(`Approval needed. The owner has not approved this yet.\n${error.approval.url}\nCode: ${error.approval.code.slice(0, 4)}-${error.approval.code.slice(4)}\n${error.approval.then === "repeat" ? "After the owner approves, run the same command again." : "After the owner approves, run the same command again with the approval code."}\n`);
    process.exitCode = 3;
    return;
  }
  if (jsonMode && command === "item" && error instanceof PreflightNotReadyError) process.stdout.write(`${JSON.stringify({ ok: false, error: { code: error.code, message: error.message }, preflight: error.preflight })}\n`);
  else if (jsonMode && command === "network") process.stdout.write(`${JSON.stringify(publicNetworkError(error))}\n`);
  else if (jsonMode && command === "item" && (["status", "remove"].includes(process.argv[3] ?? "") || (process.argv[3] === "call" && !(process.argv[5] ?? "-").match(/^[^-]/u)))) process.stdout.write(`${JSON.stringify(error instanceof KeyBudgetError ? publicKeyBudgetError(error) : publicSkillAccessError(error))}\n`);
  // A managed service writes to a shared log, so startup failures there carry a time.
  else {
    const hint = helpHint(process.argv.slice(2), message);
    process.stderr.write(`${process.argv.includes("--service-config-home") ? `${new Date().toISOString()} ` : ""}${message}\n${hint === undefined ? "" : `${hint}\n`}`);
  }
  process.exitCode = process.platform === "linux" && command === "mcp" && process.argv[3] === "serve" && process.argv.includes("--service-config-home") && isDefinitiveAuthorizationFailure(error)
    ? SERVICE_AUTH_REQUIRED : error instanceof ControllerError ? error.exitCode : 1;
  // The device relay service must really exit so its supervisor can act on the code; leftover timers would keep it alive.
  if (command === "mcp" && process.argv[3] === "serve" && process.argv.includes("--service-config-home")) process.exit(process.exitCode);
});

/** What `frely service` share/list/stop/remove use to reach the account and run frpc. */
function serviceDeps(signal: AbortSignal = new AbortController().signal) {
  return {
    control: accountServiceControl, probe: probeTcp, ensureFrpc: () => ensureFrpc({ log: (text: string) => { process.stdout.write(text); } }), spawnFrpc: spawnFrpcProcess, signal,
    installDaemon: async () => { await installDeviceRelayService(); },
    shareControl: accountShareControl,
    model: {
      share: shareLocalProvider, confirmLan: (baseUrl: string) => confirmLanEndpoint(baseUrl, providerIo()),
      probe: () => probeLocalEndpoints(DEFAULT_LOCAL_MODEL_URLS, 2_000), interactive: providerIo().interactive, ask: askTerminal,
    },
  };
}
