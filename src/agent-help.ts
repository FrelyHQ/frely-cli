import { VERSION } from "./version.js";

export const COMMANDS = [
  { id: "login", usage: "frely login [--relay <url>] [--browser] [--if-needed | --pairing-code <code>] | frely login --wait | frely login --email <address> [--invite <link>] [--no-wait] [--quiet] | frely login --code <code> [--host <host>] [--link on] [--quiet]", auth: "browser-or-email", effect: "authorization", purpose: "Authorize the CLI for the user's Frely account. Prints a pairing code and verification page by default, then waits for the user to approve in a signed-in browser, on the same or another device. --browser opens the local browser; --if-needed skips pairing when already signed in. A prefilled --pairing-code only registers a pending request; the account owner must still approve it. Continue the task when it exits; if the command is stopped first, run `frely login --wait` to resume on the same link. With --email, Frely emails a code and a confirm link, and the command waits up to 10 minutes: the user either clicks the link or gives you the code to run `frely login --code <code>` (enter only the 6 digits; the mail also shows a short reference such as K7, which is only for matching the mail). `--code <code> --host <host>` also installs the frely Skill in the same step; add `--link on` only when the user said they want remote control of this computer too: entering the code then also turns it on (no second approval); `--quiet` prints one line. Code mails are limited (one a minute, five an hour per computer, plus server limits): never retry in a loop. Logging in does not turn on remote control (the computer stays `null`, connected but not controllable); the owner turns it on after a second verification, or run `frely link on`. Tell the user before asking for the code." },
  { id: "logout", usage: "frely logout", auth: "none", effect: "local-write", purpose: "Remove login, revoke Cloud authorization and stop the MCP background service." },
  { id: "self.uninstall", usage: "frely self uninstall [--yes] [--json]", auth: "optional-account", effect: "remote-write", purpose: "Remove Frely from this computer: revoke this device's Device MCP authorization, Cloud and account login on the Frely side, stop and uninstall the background service, delete saved login, device and MCP data, installed Agent Skills, the Frely-managed ~/Applications apps and ocu shims, and the frely program itself (macOS TCC permission entries cannot be deleted and are named in the notes). It lists everything first and removes nothing until the user types yes; without a terminal it only lists, and --yes confirms. Frely App and server-side Providers/Agents are not removed. Refuses to run inside device MCP. Destructive: run only when the user asks for it." },
  { id: "doctor", usage: "frely doctor [-v] [--json] | frely doctor computer [--json | --guide | --open-settings] | frely doctor agent [<id>] [--json]", auth: "optional-account", effect: "diagnostic", purpose: "Read-only check of the signed-in account, installation, available updates, MCP and connection status; -v verifies the account online and runs detailed diagnostics. It never changes anything; it prints the command that fixes a problem. `doctor computer` checks the OS permissions computer use needs; `doctor agent [<id>]` checks which agents (pi, codex, claude-code) are installed on this computer." },
  { id: "self.update", usage: "frely self update", auth: "none", effect: "local-write", purpose: "Update the current installation to the latest stable release. Windows prints a manual command; doctor checks versions." },
  { id: "help", usage: "frely help --agent --json", auth: "none", effect: "read", purpose: "Read this installed CLI's current Agent instructions." },
  { id: "link.on", usage: "frely link on [--workspace <path>] [--days 1..365] [--pairing-code <code>] [--no-browser] [--json]", auth: "account-and-browser-if-needed", effect: "authorization-if-needed", purpose: "Enable, renew, start and read device MCP. Without a stored login it first prints a device pairing code and verification page, which can be used from any device signed in to Frely; that one approval also enables device MCP, so no second approval link is needed. Unconfigured: request browser approval for --workspace (default: the home directory), install and start the background service. Expired or --days given: renew with browser approval; the MCP URL stays the same. Otherwise start the service if it is not running; a still-valid device authorization is enough for that, so an account login that can no longer be renewed (reauthorization_required) only warns and never blocks starting — run frely login for account commands. A prefilled --pairing-code reserves one pending request for the issuing account. It never turns on device access without human approval. Prompts go to stderr; stdout holds only the URL, or JSON with HTTP transport and OAuth details." },
  { id: "link.workspace.list", usage: "frely link workspace list [--json]", auth: "mcp", effect: "read", purpose: "List workspace directories for this device; the primary is marked." },
  { id: "link.workspace.add", usage: "frely link workspace add [path] [--primary|-p]", auth: "mcp", effect: "local-write", purpose: "Add a workspace directory for this device (default: current directory); takes effect on the running service without restart. With --primary it also becomes the primary workspace (an already added directory just becomes primary); the MCP authorization, key and expiry are unchanged and clients need not reconnect. Prints the full list now in effect." },
  { id: "link.workspace.remove", usage: "frely link workspace remove <path>", auth: "mcp", effect: "local-write", purpose: "Remove a workspace directory from this device's list (files are never deleted; removing the primary promotes the next one, and removing the last one leaves no workspace shared until one is added). Prints the full list now in effect." },
  { id: "link.local.list", usage: "frely link local list [--json]", auth: "none", effect: "read", purpose: "List MCP servers on this device that remote clients could use: loopback HTTP servers found automatically plus ones added by hand. Every server is off for remote clients until the owner approves it: an agent requests enablement with the device.local_mcp account tool (action enable, owner approval required), or the owner turns it on in the web console." },
  { id: "link.local.add", usage: "frely link local add <name> --url <http://127.0.0.1:port/path> [--header K=V] | frely link local add <name> [--env K=V] -- <command> [args...]", auth: "none", effect: "local-write", purpose: "Add a local MCP server by loopback URL or by the command that starts it (stdio). It is connected once to check it works; it stays off for remote clients until the owner approves it via the device.local_mcp account tool (action enable) or the web console." },
  { id: "link.local.remove", usage: "frely link local remove <name>", auth: "none", effect: "local-write", purpose: "Remove a manually added local MCP server." },
  { id: "link.status", usage: "frely link status [--json]", auth: "none", effect: "read", purpose: "Show the remote-control state (not enabled by default / on / off and locked here), its URL, workspace, authorization expiry and background service state. Makes no network request." },
  { id: "link.off", usage: "frely link off", auth: "account", effect: "remote-write", purpose: "Turn remote control off and lock it on this computer: revoke the authorization for every connected client, uninstall the background service (kept running provider-only when local Providers exist) and write a local lock. The web page cannot turn it on again; only frely link on here can." },
  { id: "agent.list", usage: "frely agent list [--json]", auth: "none", effect: "read", purpose: "List the agents frely-cli can drive (pi, codex, claude-code) with whether each is installed here, its version and what it can do (run a task, read the Frely Skill, use the Frely gateway), then the local Agents (repositories this computer runs). frely-cli does not install agents; `frely agent status <id>` prints how to install one." },
  { id: "agent.status", usage: "frely agent status <id> [--json]", auth: "none", effect: "read", purpose: "Show one agent: installed or not, version, path, capabilities, and the vendor install command when it is missing." },
  { id: "agent.run", usage: "frely agent run <id> \"<task>\" [--cwd <dir>] [--model <name>] [--wait [--wait-sec <n>]] [--json]", auth: "account-if-sites-unapproved", effect: "local-process", purpose: "Run one task in an agent installed on this computer (pi -p, codex exec, claude -p) inside the Frely sandbox, with its own login and model settings (--model is passed to the agent as given). The agent can write only --cwd (default: the current folder) and reach only its own service's sites, which the owner approves once through a link (exit code 3 with the link when nobody can wait; approve, then run the same command again). The run keeps going if this command is cut off; read it with `frely result --last --wait`." },
  { id: "agent.setup", usage: "frely agent setup [<id>] [--gateway [<url>]] [--scope global|project] [--dir <project>] [--json]", auth: "none", effect: "local-write", purpose: "Give an agent on this computer the `frely` Skill (pi, codex, claude-code; without <id> every agent that is installed here), linked into other installed agents' Skill folders (WorkBuddy, CodeBuddy, Claude Code, pi) that do not read ~/.agents/skills. It teaches the agent to sign in, use `frely api`, install marketplace items and Agents, and offer FrelyMCP only when a request needs it. Running it again refreshes the Skill and adds missing links; an edited copy is left alone, and a link you deleted is not put back unless you name that agent. Does not enable device MCP. `--gateway [<url>]` (codex or claude-code, with <id>) also creates a new Frely API key and writes it straight into that agent's own settings, pointing it at the Frely gateway; the key never appears in this command's arguments or output. Creating a key needs the owner's approval on the web: the command prints the link and waits. The previous settings are copied to *.frely-backup first; restart the agent afterwards. --gateway only accepts addresses of the logged-in Frely instance. For chatgpt, workbuddy, codebuddy and generic hosts use `frely item install --host`." },
  { id: "item.trust", usage: "frely item trust <folder> [--check]", auth: "none", effect: "local-write", purpose: "Remember that the installed files of an item were reviewed, or with --check print trusted / not reviewed (exit 1 when not reviewed). A new version must be reviewed again." },
  { id: "item.run", usage: "frely item run <script> [args...]", auth: "cloud-oauth", effect: "local-execution", purpose: "Run an encrypted paid script of an installed item inside the Frely command sandbox. The placeholder file at the script's path calls this for you. The access lease is renewed when it is near its end; without a valid pass the script does not run." },
  { id: "item.update", usage: "frely item update [<folder>] [--confirm-requirements] [--json]", auth: "cloud-oauth", effect: "local-write", purpose: "Without a folder, first install and update the Skills your Teams require (a Team owner or a member with the Skill permission sets them; the background service does the same every 10 minutes; a folder you edited is left alone, one you removed with frely item remove stays off until you install it again), then list the installed marketplace items and say which have a newer version; those are not changed. With a folder, install the newer version into that folder, after you decide to. Frely never updates any other item by itself. A folder you edited is refused, and a new version needs a new review (frely item trust) unless Frely's scan passed for it." },
  { id: "item.publish", usage: "frely item publish <folder> [--slug <slug>] [--premium <path>]... [--manifest <file>] [--json]", auth: "cloud-oauth", effect: "remote-write", purpose: "Publish a Skill folder you wrote as a new version of your marketplace item (any account can; it counts toward your item limit, default 100, and only putting it on your profile, in a Team or in the store takes a slot there). Packages only the folder (dotfiles, skills-config and node_modules are left out, symlinks are refused), checks the limits of an unlisted Skill (256 files, 256 KB per file, 1 MB in total); a Skill opened to others must fit 64 files, 64 KB per file, 128 KB in total, and the server refuses a version or a listing that does not and requires SKILL.md with a name; the slug defaults to the metadata.frely ref slug SKILL.md declares, else that name (an explicit --slug disagreeing with the ref is refused), and the same slug again is a new version. A package carrying _raw/, *.local.yaml or identity-number-shaped text is refused locally before any request. config.schema.json at the Skill root is embedded verbatim as manifest.config (the saved-data fields it declares); --manifest <file> adds the requires/permissions capability declaration. --premium marks files or folders (ending in /) that only pass holders receive. Prints the version and the install command. Outward-facing: run only when the user asked to publish." },
  { id: "item.install", usage: "frely item install <username/name[@version]|github:<owner>/<repo>[/<path>][@<ref>]|github.com/<owner>/<repo>|frely.cloud/@<username>/<name>> [--host chatgpt|codex|claude-code|pi|workbuddy|codebuddy|generic] [--scope global|project] [--dir <path>] [--gift <code>] [--intent <code>] [--email <address>] [--code <digits>] [--no-wait] [--no-browser] [--confirm-requirements] [--config-scope global|project|skip] [--api-key-stdin] [--json]", auth: "cloud-oauth", effect: "local-write", purpose: "A plain username/name resolves Frely first and falls back to the GitHub repository of the same name only when Frely has no such item; when both exist Frely wins and the output says how to force GitHub, and a same-name GitHub user the Frely owner has not bound raises an explicit same-name warning (show it to the user). A full URL names its source outright, with or without https://: github.com/<owner>/<repo>[/tree/<ref>/<path>] is GitHub, frely.cloud/@<username>/<name> is Frely. A github:<owner>/<repo>[/<path>][@<ref>] reference (or a github.com URL) installs a public GitHub Skill straight from GitHub at the resolved commit: no Frely login or listing needed, SKILL.md must sit at the repository root or the named path, size/file limits and path checks apply, nothing is scanned (review then frely item trust), the source is recorded so frely item update <path> re-resolves the same ref and frely item remove works as usual. Otherwise: install a download-install Prompt or Skill, or a public Agent's trigger Skill, from the marketplace through Frely Cloud (installing a Skill you removed that a Team requires puts it back under the Team's automatic updates). An Agent's API key goes only through stdin (--api-key-stdin) to secure storage. Before anything is written or the paid part is fetched, an install preflight checks this computer against what the version declares it needs (apps like ego lite, CLIs like ego-browser, runtimes, accounts, platform): missing requirements stop the install with what is missing, why, and the official entry to get it (Frely and the Skill never download or install third-party software), an unsupported platform blocks it without using a pass, and items only the user can confirm (an account) need --confirm-requirements after the user checks them; frely item recheck runs the same check without installing. The paid part is installed only with a valid pass; otherwise the command prints how to buy one. Skills are saved once in ~/.agents/skills (or .agents/skills with --scope project); agents that do not read that folder (WorkBuddy, CodeBuddy, Claude Code, pi) and are installed here get a link to it (a junction on Windows, a copy if linking fails), and --host workbuddy|codebuddy|claude-code|pi links that agent even if its folder is missing. Prompts to --dir (default: current directory). Scripts are saved without execute permission. --gift <code> first claims the share link (fsl_ code) the item came with, then installs. --intent <code> (or FRELY_INSTALL_INTENT) claims an install link from a product page for the signed-in account and this device — the name may be omitted, the intent names the product — shows the bound account and version line before any charge, waits for the web payment when unpaid (exit 3 with --no-wait or on timeout; run the same command again to continue), then installs and reports installing/installed/failed back; an account mismatch, expired link or delisted version is reported with its reason code and the way out, never silently rebound or charged. A version-buyout item whose line the account does not own reports ownedLines/requiredLine/upgradePriceUsd/buyUrl instead of a bare pass refusal; automatic updates stay inside owned lines. The confirmation page opens by itself on a desktop (--no-browser or FRELY_NO_BROWSER=1 only prints the link); a claim needs one click and no sign-in. The command waits for it up to 30 minutes: keep it running, and if it has ended run the same command again (item install takes no --wait). When this computer is not signed in, add --email <address>: Frely emails one code and a confirm link that also confirm this install. The command waits up to 10 minutes and finishes the install by itself once the user clicks the link; if the user gives you the code instead, run `frely login --code <code>`, then the same install command again. With --gift and no sign-in and no --email, a link whose giver allows it is claimed without signing up: Frely makes an account that holds only that gift and signs this computer in, with no browser and no email. Such an account can claim one gift; for the next one run the command with --email <address> (a code is mailed), then again with --code <six digits> in place of --email, and the same account becomes a normal registered one that keeps its gift. An email that already has a Frely account is not merged: sign in there with frely login --email and claim the gift again. If the command was stopped, run it again: it resumes without a new email. --no-wait only sends the mail and exits (exit code 3 means the wait timed out)." },
  { id: "item.tools", usage: "frely item tools <username/name> [--json] [--replace]", auth: "cloud-oauth", effect: "remote-read", purpose: "List the tools of a remote MCP product from the marketplace, with their input schemas, without configuring it in an MCP client. The first use asks Frely for a key that works only for this MCP. If the name now belongs to a different MCP than the one connected before, it stops; --replace switches to the new one." },
  { id: "item.config", usage: "frely item config <username/name> [--write <file>] [--replace]", auth: "cloud-oauth", effect: "remote-write", purpose: "Get a new key for one remote MCP product (it replaces the previous one) and print the mcpServers JSON that MCP clients take for it; with --write the entry is merged into that JSON file (created 0600) instead of printed. The key works only for this MCP." },
  { id: "item.call", usage: "frely item call <username/name> (--input <text>|--input-stdin) [--read [<dir>] [--read-max-bytes <n>] [--read-max-rounds <n>]] [--progress-summary|--no-progress-summary] [--json] | frely item call <username/name> <tool> [--json '<object>' | --input <file>] [--replace]", auth: "installed-api-key-or-account", effect: "remote-call", purpose: "Without a tool: send the complete relevant user request to the installed Agent through model-scoped MCP. Usage may be billed. The call runs in a background worker and is recorded on this computer (run id on stderr), so a cut-off command loses nothing: use `frely result`. A long call keeps running at Frely and the worker waits for it (reading is free); `frely result` shows its newest progress line while it runs. --no-progress-summary asks the Agent not to write progress lines (use it when the user says so, for example in AGENTS.md); without a flag the account setting applies. With --read the Agent may read files of <dir> (default: the git root of the current directory) through read-only tools that run here: only files it asks for leave this computer; .git, .env*, key files, git-ignored and binary files are refused; defaults 1 MiB read and 16 rounds per run; each round is billed, and the result lists filesRead. With a tool: call that one tool of a remote MCP product and print the result as JSON (exit code 1 when the tool reports an error); --input is then a JSON file. Each call is billed or needs a pass exactly as in an MCP client; ask the user before a call that writes data they did not ask for." },
  { id: "result", usage: "frely result [<runId>|--last] [--wait [--wait-sec <n>]] [--resume] [--log [--lines <n>] [--follow]] [--json]", auth: "none", effect: "read", purpose: "Show one run from this computer, an item call or a task run (newest of either with --last or no id): running (progress so far), completed (the full text, or a task's status, exit code and log tail) or failed/interrupted. --wait blocks until an item call ends, or up to 100 seconds (--wait-sec) for a task run. --resume continues an interrupted or failed item call from the rounds already done; the interrupted round is billed again. --log shows what a task run printed, including what the sandbox blocked." },
  { id: "result.list", usage: "frely result list [<task name>] [--json]", auth: "none", effect: "read", purpose: "List recent runs on this computer, item calls and task runs together, newest first (item calls are kept 7 days, task runs 14)." },
  { id: "result.cancel", usage: "frely result cancel [<runId>|--last] [--json]", auth: "none", effect: "local-process", purpose: "Stop a running item call (the server stops and settles what was already used) or task run (with everything it started)." },
  { id: "item.status", usage: "frely item status (<username/name>|<folder>|--api-key-stdin [--relay <url>]) [--json]", auth: "none-or-api-key", effect: "read", purpose: "Show where an installed item is: the folders of a Skill, Prompt or remote MCP (and “Required by team <name> (v<N>)” when a Team requires it, with why it is not installed if it was skipped: a pass is missing, you removed it, or the folder was edited), or for an Agent its Skill and, for API-key installs, its Key budget. With --api-key-stdin, read that Key's budget without installing or logging in." },
  { id: "item.recheck", usage: "frely item recheck <username/name|folder> [--confirm-requirements] [--json]", auth: "none-or-account", effect: "read", purpose: "Recheck this computer against what a Skill declares it needs (its capability manifest: apps, CLIs, runtimes, accounts, platforms), without installing anything. A folder rechecks offline against the manifest accepted at install; a name asks the account what the current version declares, so it works before buying or installing. The result is ready, missing (each item says what is missing, why the Skill needs it, and the official entry to get it), or blocked (this platform is not supported). Exit code 1 when this computer cannot install or run it yet. Frely never downloads or installs third-party software; the user installs what is missing from its official entry, then rechecks. --confirm-requirements says the items only the user can confirm (an account, a requirement Frely has no probe for) are in place." },
  { id: "item.subscribe", usage: "frely item subscribe <username/name> [--channel stable|beta] [--json]", auth: "cloud-oauth", effect: "remote-write", purpose: "Subscribe this account's own devices to a Skill it owns or may already use (a pass or visibility), on the stable channel (the current version) or beta (the newest version). The background service installs it and keeps it at the channel version, checking every 10 minutes; switching back to stable goes back to the stable version. A new version whose capability manifest asks for more than the installed one (new permissions, dependencies, or saved-data fields) is not installed automatically: it waits as pending confirmation in frely item subscriptions until the user confirms that exact version. A folder edited since install is left alone, and a failed update keeps the previous version. Subscribing grants nothing by itself: the paid part still needs a pass." },
  { id: "item.unsubscribe", usage: "frely item unsubscribe <username/name> [--json]", auth: "cloud-oauth", effect: "remote-write", purpose: "Stop subscribing this account's devices to a Skill. What is installed stays installed; it just stops following the channel." },
  { id: "item.subscriptions", usage: "frely item subscriptions [list|sync|confirm <username/name>] [--json]", auth: "cloud-oauth", effect: "local-write", purpose: "List the Skills this account's devices are subscribed to, with channel, channel version and this device's state (up to date, needs a pass, unavailable, folder edited, update failed and rolled back, or pending confirmation with what the new version asks for). sync runs one update pass now. confirm <username/name> accepts exactly the pending version and its manifest, then installs it; run it only when the user agreed to what the new version asks for." },
  { id: "item.sync", usage: "frely item sync [status|enable <name|username/name> [--push] [--pull|--no-pull]|disable <name> [--push|--pull]|pause|resume|push [name]|install-all] [--json]", auth: "cloud-oauth", effect: "local-write", purpose: "Keep Skills the user owns in sync between their own devices, with Frely as the original. A Skill takes part when its SKILL.md declares metadata.frely {ref, channel}; config data stays in skills-config and never enters the package. enable turns sync on for this device: pull (follow the channel through subscriptions) defaults on, push (local edits auto-publish after 45s of quiet) is explicit and its first enable is the one approval for this Skill on this device; later publishes are silent until the capability manifest widens, which pauses auto-publish until re-approved. Every auto-publish is prechecked locally (denylist for skills-config/_raw/*.local.yaml/.env/secret shapes, frontmatter, 5 MiB hard cap on the zipped package); a failure blocks sync and leaves the local folder untouched, and an offline publish queues only the final state. A conflict (another device published since the base version) still publishes as the newest version and keeps the overwritten one on Frely for rollback; status shows it. disable and pause are per-device and never unpublish or stop other devices; deleting the local folder only stops sync here. install-all is the new-device step: it subscribes and installs every synced Skill (pull on, push off) and pulls the global Skill configs. Only the owner can push: a Skill shared with someone else gives them subscription updates, never a publish path." },
  { id: "item.config-setup", usage: "frely item config-setup <username/name> [--config-scope global|project|skip] [--project <dir>] [--json]", auth: "cloud-oauth", effect: "local-write", purpose: "Fill in the saved-data fields a Skill declares in manifest.config (the same fields its product page lists under Data it saves) that this computer does not have yet; fields already in the global or project skills-config are not asked again. In a terminal the user picks global or project config and types only the missing fields, secret ones with echo off, into config.yaml data: (public), data.local.yaml (private) or secrets.local.yaml mode 0600 (secret). With --json or no terminal nothing is prompted and no value is taken: the output lists the missing fields and ready-made secret_drop targets per scope (format yaml, merged into the config file), so ask the user global or project, then call secret_drop and let them type the values on the approval page; you never see them. frely item install runs the same wizard after installing (--config-scope global|project|skip)." },
  { id: "item.config-sync", usage: "frely item config-sync [status|sync|pull|push|recover] [--project <dir>] [--secret on|off] [--attachments <skill> on|off] [--json]", auth: "cloud-oauth", effect: "local-write", purpose: "Sync Skill config files (~/.agents/skills-config/<skill>/data.local.yaml and secrets.local.yaml, plus a project folder with --project) between this account's devices as client-encrypted blobs; the server only sees ciphertext, versions and sizes, and local files stay the original. Binary attachments do not sync unless opted in per Skill with --attachments <skill> on. --secret off keeps the secret blob on this device only (default on, encrypted). Hard cap 5 MiB per blob, per Skill and per user: an over-cap config is refused before upload and the local file is untouched. A new device waits until an existing device runs a sync pass to share the config key; recover rotates the key and re-uploads from this device's local files when every device key is lost. Conflicts keep both copies and never overwrite the local file. The background service syncs global configs when they change and on its periodic pass." },
  { id: "item.remove", usage: "frely item remove <username/name>|<folder> [--json]", auth: "none", effect: "local-write", purpose: "Uninstall an item: every folder `frely item install` wrote for a Skill, Prompt or remote MCP (with its links in other agents; a folder edited since install is kept and only forgotten), or an Agent's Skill and its saved API key." },
  { id: "agent.start", usage: "frely agent start <name | username/name | https://github.com/owner/repo> [--name <folder-name>] [--foreground]", auth: "account-and-api-key", effect: "local-process", purpose: "Run a local Agent (a repository with a frely.yaml) on this computer. A `username/name` or GitHub address that is not here yet is downloaded into its own folder under ~/frely-agents first and its setup runs inside the sandbox (the sandbox can write only that folder, cannot read credential folders and can reach only Frely's API plus the sites the repository lists in frely.yaml, each of which the owner approves once through a link: exit code 3 with the link when nobody can wait; approve, then run the same command again). Then it runs in the background inside the sandbox. Its model calls go through a local proxy that adds the Frely API key (saved with `frely agent key`), so the repository's code never sees it. Billed to the key like any other API call. Needs a frely.yaml with a local.run command." },
  { id: "agent.stop", usage: "frely agent stop <name>", auth: "none", effect: "local-process", purpose: "Stop a running local Agent. Run `frely agent start <name>` again afterwards to apply newly approved sites." },
  { id: "agent.remove", usage: "frely agent remove <name>", auth: "none", effect: "local-write", purpose: "Stop a local Agent and delete its folder and records (only the Agent's own folder is removed)." },
  { id: "service.stop", usage: "frely service stop <id|label>", auth: "none", effect: "local-process", purpose: "Stop any share on this computer by id or label (model, mcp, a2a, http, folder, or a pending approval; ids come from `frely service list`): http/folder links are revoked and disconnected at once, a pending share is cancelled, an mcp/a2a service stops being kept connected but stays registered, and a model share prints its Frely page instead of deleting the Provider. Also stops sharing a task shared with `frely service share --type task`." },
  { id: "agent.logs", usage: "frely agent logs <name> [--lines <n>] [--follow]", auth: "none", effect: "read", purpose: "Show what a local Agent printed, including what the sandbox blocked." },
  { id: "service.list", usage: "frely service list [--json]", auth: "none", effect: "read", purpose: "List every share on this computer (model, mcp, a2a, http, folder, and agent shares still pending the owner's approval) with id, status and origin (agent, owner or cli). The same list the port_share tool returns with action=list." },
  { id: "service.remove", usage: "frely service remove <id|label>", auth: "none", effect: "local-write", purpose: "Remove a shared mcp/a2a service from Frely (products that pointed at it become unreachable); an http/folder share is stopped and revoked, and a model share prints its Frely page instead." },
  { id: "agent.key", usage: "frely agent key --api-key-stdin | --clear", auth: "account", effect: "local-write", purpose: "Save the Frely API key that local Agents use for model calls; it goes only through stdin to secure storage. FRELY_API_KEY overrides it." },
  { id: "task.local.add", usage: "frely task local add <name> [--cwd <dir>] [--net <site>]... [--env K=V]... [--timeout <seconds>] [--model <name> [--fallback-model <name>]...] [--cron \"<m h dom mon dow>\" [--tz <zone>] [--catch-up once|skip]] [--replace] [--root | --local-user] (-- <command...> | --command-file <path>)", auth: "none", effect: "local-write", purpose: "Define a task (--command-file reads the command from a file; --root: runs as root outside the sandbox, only after the owner runs `approve <name> --root` at a terminal, never for you to run; script only, no --env/--net/--model): with --model the program gets OPENAI_BASE_URL/OPENAI_API_KEY (a placeholder) and FRELY_MODEL, and Frely forwards its calls: to a model endpoint registered here (frely provider add) directly, with no relay and no Credit, or else to the Frely gateway with your API key; a fallback model is used only when the first cannot be started (unreachable, unknown, key rejected). a shell command that runs on this computer inside the Frely sandbox. It can write only its folder (--cwd, default the current directory) and the temp folder, cannot read credential folders, and can reach only the sites listed with --net after the owner approves them (frely task local approve). With --cron the background service starts it on schedule. --local-user: only a plain cron command, as the owner (not root), after separate approval of the task and schedule at their own terminal. It cannot be shared or triggered remotely. With --agent and no --cwd it also creates the task folder ~/Frely/tasks/<name> (README.md, AGENTS.md, .agents/skills, examples/, deps/, in/, out/), so the agent can take orders from other people; inside the command sandbox it only creates that folder and a draft (the owner runs frely task local add --draft <name> in their own terminal). --agent-config <dir> optionally gives the agent its own login and settings folder; how it gets its model is up to you." },
  { id: "service.share.task", usage: "frely service share --type task <name> [--workspace none|read|worktree] [--description <text>] [--charge-my-credit]", auth: "account", effect: "authorization-if-needed", purpose: "Share a task as an A2A service (a `task-<name>` service on Frely). Callers send only a text request; the instructions, command, folder and limits stay as defined. The owner approves this exact definition at a terminal on this computer; changing the task delists the share. A pi task's --workspace: none (a one-time empty folder, default), read (answers about the project, which is not changed) or worktree (a git worktree per call; nothing is committed to main or pushed; the result is the answer plus a diff summary). Only a model registered on this computer is allowed unless --charge-my-credit accepts gateway fees on your Credit. One call runs at a time, three wait, more are answered busy at no charge. The background service serves it." },
  { id: "task.local.handled", usage: "frely task local handled <runId>", auth: "none", effect: "local-write", purpose: "Mark the worktree changes of a remote call as dealt with. At 10 unhandled worktree calls a shared task answers busy." },
  { id: "task.local.list", usage: "frely task local list [--json]", auth: "none", effect: "read", purpose: "List task definitions and their schedules." },
  { id: "task.local.show", usage: "frely task local show <name> [--json]", auth: "none", effect: "read", purpose: "Show one task definition: command, folder, sites, schedule and definition hash." },
  { id: "task.local.remove", usage: "frely task local remove <name>", auth: "none", effect: "local-write", purpose: "Remove a task definition. Its past runs stay for 14 days." },
  { id: "task.local.schedule", usage: "frely task local schedule <name> (--cron \"<m h dom mon dow>\" [--tz <zone>] [--catch-up once|skip] | --pause | --resume | --clear)", auth: "none", effect: "local-write", purpose: "Set, pause, resume or clear a task's cron schedule. A slot missed while the computer was off runs once when the background service is back (if at most a day old). Use --catch-up skip to run only in the scheduled minute. A task still running is skipped, not doubled." },
  { id: "task.local.approve", usage: "frely task local approve <name> [--root [--revoke] | --local-user [--revoke]]", auth: "account", effect: "authorization-if-needed", purpose: "Ask the owner to approve the sites a task wants to reach, through an approval link (exit code 3 with the link when nobody can wait). A schedule uses only the sites approved when it fires. For --root, the owner approves the exact privileged command at a terminal (a sudo step). For --local-user, the owner approves the exact non-root command and schedule at a terminal. Either approval can be revoked at that terminal." },
  { id: "task.local.start", usage: "frely task local start <name> [--wait [--wait-sec <n>]] [--json] | frely task local start <name> --workspace session", auth: "none", effect: "local-process", purpose: "Run a task now in its own detached worker: the run keeps going if this command is cut off, the terminal closes or the connection reconnects. Prints the run id; --wait also waits up to --wait-sec (at most 100) and prints the result. At most 8 runs at the same time on a computer." },
  { id: "task.reminders", usage: "frely task reminders setup|status|sync|off [--json]", auth: "account", effect: "local-write", purpose: "macOS only. Link your cloud tasks to Apple Reminders. setup turns it on and creates the list \"Frely\" (needs `brew install keith/formulae/reminders-cli` and Reminders access, which macOS asks for once on screen); status shows whether the link is on and whether this computer may read Reminders; sync runs one sync now; off turns it off. Once on, the background service syncs every few minutes: tasks with a date or schedule, or in progress, appear with their next date; ticking one off completes a task without steps and only confirms a task with steps." },
  { id: "task.list", usage: "frely task list [--status open|in_progress|done|cancelled|archived] [--q <query>] [--sort title|status|updated_at] [--direction asc|desc] [--page <n>] [--page-size <n>] [--json]", auth: "account", effect: "remote-read", purpose: "List your cloud tasks with step progress. A task is a goal and a plan of steps. Archived tasks are hidden unless --status archived. --q takes plain words (matched against title and notes) and GitHub-Issues-style qualifiers: is:open|done|cancelled|archived, tag:x (repeat for AND), -tag:x, no:tag, sort:updated|created|title|start." },
  { id: "task.show", usage: "frely task show <taskId> [--json]", auth: "account", effect: "remote-read", purpose: "Show a task and its plan. Each step has a status, a device and a result summary." },
  { id: "task.add", usage: "frely task add <title> [--description <text>] [--step <instruction> [--device <id>]]... [--tag <tag>]... [--json]", auth: "account", effect: "remote-write", purpose: "Create a task, optionally with its plan: --step repeats, in order, each optionally followed by --device <device id> (one of your devices). The cloud holds the only copy; the same tasks are in the web console and the FrelyMCP task.* tools." },
  { id: "task.update", usage: "frely task update <taskId> [--title <text>] [--description <text>] [--status open|in_progress|done|cancelled|archived] [--tag <tag>]... [--json] | frely task archive <taskId>", auth: "account", effect: "remote-write", purpose: "Change a task's title, description, status or tags (--tag repeats and replaces the whole tag set); `frely task archive <taskId>` archives it, the only delete and not reversible." },
  { id: "task.plan", usage: "frely task plan <taskId> [--step <instruction> [--device <id>]]... [--json]", auth: "account", effect: "remote-write", purpose: "Set the plan: the steps that have not started are replaced by the given steps in order; started and finished steps stay. Without --step the unstarted steps are cleared." },
  { id: "task.step", usage: "frely task step add <taskId> <instruction> [--device <id>] [--executor pi|codex|claude-code] | frely task step update <taskId> <stepId> [--instruction <text>] [--device <id>] [--executor pi|codex|claude-code] [--status pending|succeeded|failed|skipped|cancelled] [--result <text>] [--json]", auth: "account", effect: "remote-write", purpose: "Append a step, or edit one: instruction, device and executor (the agent that runs it; the device's default agent when not set; a non-default agent needs a device scope the owner signed for it) only while it is pending; status and a result summary (what later steps read) by hand. A step a device is running cannot be edited." },
  { id: "task.condition", usage: "frely task condition add <taskId> --script <file> --device <id> --every <minutes> [--json]", auth: "account", effect: "remote-write", purpose: "Make a task wait for a script: it runs every N minutes (at least 5) on that device inside the sandbox, with no network and no credentials, and exit code 0 means the condition is met. The script's sha256 is signed into the device access the owner approves with a passkey; an edited script needs that approval again." },
  { id: "task.schedule", usage: "frely task schedule <taskId> --cron \"<m h dom mon dow>\" --tz <zone> [--until <iso>] [--json]", auth: "account", effect: "remote-write", purpose: "Run a cloud task on a cron schedule (as often as every minute; the plan restarts on each fire). Use this, not crontab or launchd, to run something repeatedly; the owner approves device access on the web." },
  { id: "model.serve", usage: "frely model serve [--name <name>] [--hours <n> | --until <time>] [--limit <USD>] [--period <USD>/<n>m|h|d|w] [--port <n>] [--local-token] [--json]", auth: "account", effect: "authorization", purpose: "Give programs on this computer a model endpoint that needs no key: http://127.0.0.1:4141/v1 (OpenAI) and http://127.0.0.1:4141 (Anthropic). It creates a Frely API key for it with the expiry (--hours, default 24, or --until) and spend limits (--limit in total, --period per window, for example 5/1d) in one approval on the web, exactly like creating a key there; the key stays in this computer's secure storage and the background service adds it to each model call, so the program can use any placeholder key. Only requests to 127.0.0.1 or localhost on that port are served, never one from a web page; --local-token also requires a random local token as the API key. Without --name it is this computer's default authorization; --name makes another one with its own key, limits and port (from 4142). When the key expires or reaches its limit, calls answer 401 or 402 with the command to run again. Billed to that key." },
  { id: "model.status", usage: "frely model status [--json]", auth: "none", effect: "read", purpose: "List this computer's model endpoints: name, base URLs, key prefix, expiry and local token. Makes no network request." },
  { id: "model.stop", usage: "frely model stop [--name <name> | --all]", auth: "account", effect: "authorization", purpose: "Stop a model endpoint (default: the default one) and revoke its key, which needs the owner's approval on the web; a key that already expired is removed without approval." },
  { id: "provider.add", usage: "frely provider add [ollama|openai-compatible] [--url <http://host:port/v1>] [--models <a,b>] [--name <name>] [--key-stdin] [--max-concurrent <n>]", auth: "none", effect: "local-write", purpose: "Register a model endpoint (loopback, or any address this computer can reach, such as a LAN gateway; the owner confirms a non-loopback address by typing yes in a terminal) for tasks on this computer only. Nothing is created on Frely's servers, no Provider slot is used and nobody else can reach it. --key-stdin saves the endpoint's own key in this computer's secure storage. Tasks use it with frely task local add --model <name>." },
  { id: "provider.remove", usage: "frely provider remove <id>", auth: "none", effect: "local-write", purpose: "Remove a model endpoint registered on this computer only (and its saved key). A shared Provider is removed in the Frely console." },
  { id: "provider.key", usage: "frely provider key <id> (--key-stdin | --clear)", auth: "none", effect: "local-write", purpose: "Save or remove the upstream key of a registered model endpoint in this computer's secure storage." },
  { id: "provider.list", usage: "frely provider list [--json]", auth: "account", effect: "read", purpose: "List configured local Providers." },
  { id: "service.share.http", usage: "frely service share --type http --port <n> [--ttl <hours>|<days>d] [--visibility self|team|link] [--label <text>] [--rewrite-host] [--background] [--json]", auth: "account", effect: "remote-write", purpose: "Make a web service on this computer (http://127.0.0.1:<port>) reachable from the Internet at its own address through Frely's relay, until Ctrl+C or expiry (24 hours unless --ttl says otherwise, at most 30 days; --ttl takes hours or days such as 8h or 7d). Visitors sign in to Frely first and open it only if --visibility allows them: self (you only, the default), team, or link (anyone without signing in, only if the platform Owner allows public shares). Needs the owner's approval in the browser each time (an approval link and code are printed; the command waits and continues by itself). The relay allowance is a plan limit per UTC week; --rewrite-host sends Host: localhost to dev servers that refuse other names. With --background (use it from an agent or the command sandbox, and for a preview that must outlive the command) the command waits for the approval, prints the link and exits; the device background service keeps it connected until the link expires (8 hours unless --ttl says otherwise). Not the same as `frely service share model` (local models) or `frely link tunnel` (command sandbox). From an AI client, prefer the port_share tool (type=http, port only): probe first, give the user the approval link it returns, then poll port_share action=list instead of sharing again." },
  { id: "service.share.folder", usage: "frely service share --type folder <path> [--ttl 8h|24h|2d..30d] [--visibility self|team|link] [--label <text>] [--background] [--json]", auth: "account", effect: "remote-write", purpose: "Share a folder on this computer read-only at its own link through Frely's relay. Visitors sign in to Frely first and open it only if --visibility allows them: self (you only, the default), team, or link (anyone without signing in, only if the platform Owner allows public shares). Dot files, symlinks that escape the folder and credential paths are never served, and HTML/SVG files only download. Needs the owner's approval in the browser each time (an approval link and code are printed; the command waits and continues by itself). Without --background it runs until Ctrl+C or expiry (8 hours unless --ttl says otherwise, up to 30 days with --ttl 2d..30d); with --background the command waits for the approval, prints the link and exits, and the device background service serves the folder until the link expires. From an AI client, prefer the port_share tool (type=folder, workspace-relative path): it returns the approval link at once instead of blocking." },
  { id: "service.share", usage: "frely service share --type mcp|a2a (--port <n> | --url <http(s)://host:port>) [--label <text>] [--background] [--json] | frely service share model [ollama|openai-compatible] [--url <http://host:port/v1>] [--models <a,b>] [--name <text>] [--slot <slot-id> | --creator] [--max-concurrent <n>] [--json]", auth: "account", effect: "remote-write", purpose: "`share model` publishes the models of a local model server (Ollama, LM Studio, vLLM, llama.cpp, or a gateway at any address this computer can reach, such as a LAN, Tailscale or public https address, which you confirm by typing yes in a terminal) as a Frely Provider: it uses one personal Provider slot, or the Creator Provider limit, and connects this device to Frely's Device Relay so calls reach the server. The server's API key is never typed here: when the server wants one, the Provider is prepared without models and you set the key in Frely (Providers), which then reads the models and enables it. Every Provider starts disabled: enable it on its Frely page (the command prints it) to call its models under your own call names; to sell them, set a price and put them in a Plan in Frely. An unfinished share is resumed by running it again. Otherwise: connect an MCP server or A2A Agent that runs on this computer (--port) or at an address this computer can reach (--url; you confirm it by typing yes) to Frely so you can sell it, without a public address: only Frely's own cloud can reach it, the port never leaves this computer, and Frely never supplies a target. Runs until Ctrl+C, or with --background the device background service keeps it connected. Prints this week's remaining relay allowance; relayed traffic counts against the weekly relay allowance." },
  { id: "link.tunnel", usage: "frely link tunnel <host>:<port> [--local-port N]", auth: "none", effect: "local-execution", purpose: "Run inside a sandboxed command (run_command): listen on 127.0.0.1:<local-port> (default: the same port) and forward each TCP connection to host:port through the command sandbox's proxy, so database and redis clients connect to 127.0.0.1 without turning the sandbox off. Start it in the same command as the client, for example `frely link tunnel db.example.com:5432 & sleep 1; psql -h 127.0.0.1 ...`. Prints the local address and runs until killed." },
  { id: "vault", usage: "frely vault login [--server <url>] | frely vault status", auth: "none", effect: "local-write", purpose: "`login` is run once by the user in a terminal on this computer (interactive: do not run it for them): it signs the Bitwarden CLI (bw, brew install bitwarden-cli) in to a dedicated account in Frely's protected data folder. Afterwards unlock with secret_drop target kind vault_unlock, save a new site login with secret_drop target {\"kind\":\"vault_item\",\"url\":\"https://example.com/login\",\"name\":\"optional\"} (the user types the username, password and optional TOTP secret on the approval page; you get only saved or exists), or save a secure note with secret_drop target {\"kind\":\"vault_item\",\"name\":\"zen-quant webhook\",\"fields\":[{\"name\":\"API_TOKEN\",\"label\":\"API token\",\"type\":\"password\"}]} (field names are environment variable names, password fields are hidden; a note with that name keeps its other fields; you get created or updated). There is no CLI command that writes the vault. Log in to sites with the site_login tool; run a command with a note's fields as environment variables with process vaultItem or frely device run --vault-item (values never shown). A locked vault makes these fail until unlocked. `status` shows the bw login state; `lock` is not available yet (the vault locks itself after 8 hours)." },
  { id: "link.proxy", usage: "frely link proxy [<http://host:port> [--no-proxy <list>] | --clear]", auth: "none", effect: "local-write", purpose: "Show, save or remove the HTTP(S) proxy that the command sandbox forwards its network traffic to (your own proxy, for example Clash). Without one saved it uses the HTTPS_PROXY / HTTP_PROXY / ALL_PROXY of the CLI process and, on macOS, the system proxy. Your proxy settings are never changed. Takes effect when the MCP service restarts." },
  { id: "device.list", usage: "frely device list [--json] | frely device add [--prefill]", auth: "login", effect: "authorization-if-needed", purpose: "List your Frely devices with online state and workspaces (device action=list). add prints token-free setup instructions. Only when requested, --prefill creates a one-use code to register one pending device; the owner still approves." },
  { id: "device.run", usage: "frely device run <device> [--cwd <dir>] [--timeout <s>] [--background] [--vault-item <note>] -- <command> [--json] [--out <file>]", auth: "login", effect: "remote-execution", purpose: "Run a shell command on a device inside its sandbox and print its output; --background returns a process id; --vault-item passes the fields of that Bitwarden secure note on the device as environment variables (values never printed: *** in output). The command's own failure is exit code 2." },
  { id: "device.ps", usage: "frely device ps <device>", auth: "login", effect: "read", purpose: "List background commands on a device." },
  { id: "device.logs", usage: "frely device logs <device> <id> [--follow]", auth: "login", effect: "read", purpose: "Output of a background command; --follow shows it live until it ends." },
  { id: "device.kill", usage: "frely device kill <device> <id>", auth: "login", effect: "remote-execution", purpose: "Stop a background command on a device." },
  { id: "device.read", usage: "frely device read <device>:<path> [--lines a:b] [--json] [--out <file>]", auth: "login", effect: "read", purpose: "Print a file on a device (UTF-8, up to 1 MiB). A Windows drive path such as C:\\x is this computer, not a device." },
  { id: "device.ls", usage: "frely device ls [<device>[:<path>]] [--json]", auth: "login", effect: "read", purpose: "List a folder on a device; with only a device, its workspace roots." },
  { id: "device.grep", usage: "frely device grep <device>:<path> <text> [--regex] [--case] [--max <n>]", auth: "login", effect: "read", purpose: "Search file contents on a device." },
  { id: "device.edit", usage: "frely device edit <device>:<path> (--from <local file> | --patch <json file>) [--overwrite]", auth: "login", effect: "remote-write", purpose: "Write a device file from a local file, or apply line-range edits from a JSON file." },
  { id: "device.permission", usage: "frely device permission request <device> --resource <name> --reason <text> [--command <text>] [--mode once|lease|window|week|authorization|permanent] | confirm <code> [A|B|C|D|E|F] | wait <short code> [--then '<command>']", auth: "login", effect: "authorization", purpose: "Ask the owner to open what the device sandbox blocks. Durations default to the narrowest: once (this command only, default with --command), lease 15 minutes (default without a command), window 12 hours, week 7 days, long-term authorization (until the device authorization ends; Cloud up to 1 year), or permanent as the owner's choice for a narrow folder only (strong factor required; --mode permanent is sent as authorization). High-risk resources are capped at 7 days by the server (no long-term) and the output names the actual mode. Exit code 3 prints the approval link and the wait command: show the link to the user, then run `frely device permission wait <short code> --then '<original command>'` in the background so the original command runs once they approve." },
  { id: "file.put", usage: "frely file put <local file | device:path>... [--json]", auth: "login", effect: "remote-write", purpose: "Upload one file, or share 2–20 files through one private gallery link with image previews and individual downloads. Prints the short link first. Do not paste file contents or base64." },
  { id: "file.drop", usage: "frely file drop [<file>] [--shell sh|powershell] [--json]", auth: "login", effect: "remote-write", purpose: "Get a file from a machine without the CLI: give the user the printed one-time snippet (sh by default; --shell powershell for Windows)." },
  { id: "file.get", usage: "frely file get <id> [<local path> | <device>:<path>] [--overwrite] [--json]", auth: "login", effect: "local-write", purpose: "Download a shared file to this computer (checked by SHA-256) or send it to a device. Refuses to replace an existing file without --overwrite." },
  { id: "file.list", usage: "frely file list [--json] | frely file rm <id> | frely file share <id> --scope self|team|link [--json]", auth: "login", effect: "remote-write", purpose: "List shared files with their links, delete one, or set who can open its link (self: you only, team, link: anyone with the link)." },
  { id: "api", usage: "frely api list [--json] [--group <group>] | frely api describe <name> | frely api call <name> [--json '<object>' | --input <file>] [--out <file>] [--wait] [--help]", auth: "login", effect: "subcommand-dependent", purpose: "Discover and call your Frely account's business operations (the same tools FrelyMCP offers through frely_list/frely_call), and FrelyMCP's own tools (browser, models, web_fetch, local_mcp_call, store, ...). `list` prints FrelyMCP's own instructions and tools, then the account operations; with --json it prints {account, tools}. A name with a dot (keys.create) is an account operation; any other name is a FrelyMCP tool, called with `--json '<object>' | --input <file> [--out <file>]`. Read-only discovery runs on the account's own login; the first write call asks you to approve this computer in a browser. `list` is grouped and compact (add --json for the full tool list); use describe before call; parameters and results are JSON; --input reads a file up to 512 KiB. When a call needs the owner's approval the error links to it; run the call with --wait (in the foreground, tool timeout of at least 10 minutes) to show the user the link first and then block until they approve on their phone or the web, so the call finishes by itself and you need not be told. Never background or kill it." },
  { id: "app.install", usage: "frely app install [--force] [--json]", auth: "local", effect: "local-write", purpose: "Explicit opt-in only (the Frely App project is paused; install/link on never install or launch it). Install the Frely App: Homebrew cask when available, otherwise a verified download (SHA-256) from the FrelyHQ/frely-cli release mirror; quarantine is preserved." },
  { id: "app.open", usage: "frely app open [--window]", auth: "local", effect: "local-write", purpose: "Launch the Frely App in the background (menu bar) or with its main window via --window." },
  { id: "app.status", usage: "frely app status [--json]", auth: "local", effect: "read", purpose: "Show whether the Frely App is installed, its version, install path, running state and how it is managed." },
  { id: "app.update", usage: "frely app update [--json]", auth: "local", effect: "local-write", purpose: "Update the Frely App through Homebrew or by re-downloading the latest release." },
  { id: "app.uninstall", usage: "frely app uninstall", auth: "local", effect: "local-write", purpose: "Uninstall the Frely App. Credentials stay with frely-cli." },
  { id: "link.computer.on", usage: "frely link computer on", auth: "local", effect: "local-write", purpose: "Lift the local block set by `frely link computer off`. Computer use (desktop control by a remote MCP client) is built in and stays off until the owner turns it on for the device on the Frely connections page (passkey or authenticator code required). The drivers are externally installed and routed by lock state (Cua Driver unlocked, Open Computer Use Locked Use locked); Frely discovers and verifies them but never downloads, installs or updates either, and a missing driver is reported with official install guidance. Its permission check is walked once. On macOS the first use asks that Mac for Accessibility and Screen Recording permission for the exact driver app. Desktop takeover was removed; only browser takeover and computer use remain." },
  { id: "doctor.computer", usage: "frely doctor computer [--json | --guide | --open-settings [accessibility|screen-recording|all]] | frely doctor computer locked-use enable|disable|status [--json]", auth: "local", effect: "local-execution", purpose: "Check computer-use permissions and show which externally installed open-computer-use copy (pinned or discovered and signature/version verified) and exact app path they belong to; when none is installed it prints official install guidance (npm i -g open-computer-use, or brew on macOS) instead of installing anything. --open-settings also reveals the app in Finder. On a local interactive Mac terminal the command guides you through missing permissions in System Settings; --guide reopens the guide even when granted; --open-settings jumps straight to the missing Accessibility/Screen Recording panes (also headless), or to one named pane with --open-settings accessibility|screen-recording|all even when granted, and the output prints copyable open commands. Output also shows Locked Use state (installed/enabled/session) with an explicit blocker when the screen is locked without it. `doctor computer locked-use enable|disable` triggers the upstream Locked Use install/removal, which needs macOS administrator authentication in the user's desktop terminal and refuses headless runs; `locked-use status [--json]` only reports. --json and piped Mac output only check status and never open settings unless --open-settings is given." },
  { id: "link.computer.runtime", usage: "frely link computer runtime [--json] | frely link computer runtime use external [--path <binary>]", auth: "local", effect: "local-write", purpose: "Show the externally installed open-computer-use copy computer use runs (pinned, or discovered and signature/version verified) with version and path, and list detected user-installed copies; when none is installed, print official install guidance (npm i -g open-computer-use, or brew tap ifuryst/open-computer-use && brew install open-computer-use on macOS) — Frely never downloads or installs it. `use external` pins a detected copy only after verifying its macOS bundle id, Developer ID team and version compatibility, and the pin is re-verified on every use. There is no Frely-managed runtime; `use managed` only explains that and prints the guidance. macOS permissions belong to the exact app shown, so re-grant after switching copies." },
  { id: "doctor.agent", usage: "frely doctor agent [<id>] [--json]", auth: "none", effect: "read", purpose: "Check whether the agents frely-cli can drive (pi, codex, claude-code) are installed on this computer, with their version, and print the command that sets one up or installs it. Read-only." },
  { id: "link.computer.off", usage: "frely link computer off", auth: "local", effect: "local-write", purpose: "Block computer use on this device at once, whatever the web page says. The web page cannot lift this; only `frely link computer on` does." },
  { id: "link.desktop", usage: "frely link desktop [on|off|status] [--json]", auth: "local", effect: "local-write", purpose: "Desktop takeover has been removed from Frely; every form of this command only says so explicitly and cleans up the Frely Desktop Helper earlier versions installed (only the copy Frely installed; a copy the owner put in ~/Applications themselves is left untouched). Browser takeover and computer use (including Locked Use) are still available; use `frely link computer on` for computer use. macOS TCC entries for the helper must be removed by hand in System Settings > Privacy & Security." },
  { id: "link.computer.status", usage: "frely link computer status [--json] | frely link computer locked-use enable|disable|status [--json]", auth: "local", effect: "read", purpose: "Show whether computer use is blocked locally, which externally installed open-computer-use copy it uses (pinned or discovered, version and exact path), and whether one is installed at all; a missing driver reports official install guidance, never a silent install." },
  { id: "network", usage: "frely network setup|status|find|use|logout [--json]", auth: "network", effect: "subcommand-dependent", purpose: "Access Frely Network (preview) using its separate setup and credentials." },
] as const;

export function agentHelp() {
  return {
    schemaVersion: "frely.cli.agent-help.v1",
    cliVersion: VERSION,
    bootstrapVersion: 2,
    skill_update_required: false,
    instructions: [
      "Use this installed CLI's command contract instead of remembered command syntax.",
      "For an installed Agent, pass the user's complete relevant request through stdin to item.call and return its result.",
      "A Skill installed with an API key does not require account login or local MCP execution setup.",
      "Read credentials from a secure input channel; never put them in argv, Skills, ordinary configuration, or logs.",
      "Use --json where the command advertises it. A nonzero exit status means failure; surface the returned error.",
      "A Key amount limit is a spending cap. It reserves no funds and remains subject to its owner's available Plan allowance and Credit.",
      "Budget sources are independent constraints. Do not sum their remaining amounts or describe them as a Key balance.",
      "Installing a remote Agent Skill does not replace the host's current model provider.",
      "Remote control lets other clients (HTTP MCP clients with OAuth, frely device run from another computer, hosted Agents) use this computer. It is not enabled after install; the owner turns it on from the web page after two-step verification, or with frely link on. Commands execute on the device, not on the calling computer.",
      "Use frely link on to enable remote control, start it, or read its MCP address; frely link off turns it off and locks it on this computer (only frely link on there lifts the lock); frely link status and frely doctor [-v] show status and diagnostics.",
      "If MCP is unconfigured or expired, frely link on requests browser approval; otherwise it only ensures the service is running and prints the URL. Existing workspaces stay unchanged.",
      "To show the user files or images, run `frely file put <file>...` and send the link it prints. Use 2–20 files for one gallery; do not paste bytes or base64.",
      "Remote clients of one device share its workspace and managed processes. Shell uses the device OS account; it is not a workspace sandbox.",
    ],
    commands: COMMANDS,
  };
}

/** Group key per command id, in the order the summary lists them. Keys are what `frely help --agent --json <group>` accepts. */
const AGENT_GROUPS: readonly { key: string; title: string; test: (id: string) => boolean }[] = [
  { key: "account", title: "Account and CLI", test: (id) => ["login", "logout", "doctor", "help", "vault"].includes(id) || id.startsWith("doctor.") || id.startsWith("self.") },
  { key: "api", title: "Account API and FrelyMCP tools", test: (id) => id === "api" },
  { key: "items", title: "Marketplace items", test: (id) => id.startsWith("item.") },
  { key: "results", title: "Runs on this computer", test: (id) => id === "result" || id.startsWith("result.") },
  { key: "agent", title: "Agents on this computer", test: (id) => id.startsWith("agent.") },
  { key: "device", title: "Control your devices", test: (id) => id.startsWith("device.") || id.startsWith("file.") },
  { key: "link", title: "Let others control this computer", test: (id) => id.startsWith("link.") },
  { key: "task", title: "Tasks (cloud plan, and tasks run on this computer)", test: (id) => id.startsWith("task.") },
  { key: "model", title: "Model endpoint without a key", test: (id) => id.startsWith("model.") },
  { key: "providers", title: "Providers", test: (id) => id.startsWith("provider.") },
  { key: "service", title: "Services this computer shares", test: (id) => id.startsWith("service.") },
  { key: "app", title: "Frely App", test: (id) => id.startsWith("app.") },
];

/** Commands meant for services, not for an Agent to pick; listed in the summary only with --all. */
const INTERNAL_IDS: ReadonlySet<string> = new Set(["network", "item.run"]);

/** Examples and confirmation notes, shown only in the detail view. Keep to commands an Agent runs often. */
const DETAILS: Readonly<Record<string, { examples?: readonly string[]; confirm?: string }>> = {
  login: {
    examples: ["frely login", "frely login --email user@example.com", "frely login --code 123456"],
    confirm: "Give the pairing page and code to the user so they can approve in their own browser.",
  },
  api: {
    examples: ["frely api list", "frely api describe credit_products.list", "frely api call credit_products.list --json '{}'", "frely api call <tool> --json '{...}' --wait"],
    confirm: "Ask the user before any call that spends Credit, buys something or changes credentials. A call that needs the owner's approval prints a link: show it to the user, and use --wait in the foreground.",
  },
  "item.call": {
    examples: ["printf '%s' \"$REQUEST\" | frely item call alice/reviewer --input-stdin --json", "frely item call alice/reviewer --input 'summarize this repo' --read --json", "frely result --last --wait"],
    confirm: "Usage may be billed; tell the user before adding --read. On payment_required do not ask the user to sign in again: offer a Credit top-up through frely api.",
  },
  "item.install": {
    examples: ["frely item install alice/skill-name --host claude-code --json", "frely item install alice/prompt-name --scope project --dir ./my-project"],
    confirm: "A paid part needs a pass; the command prints how to buy one. If the output says Frely has not scanned a Skill, read every file in it before use.",
  },
  "link.on": {
    examples: ["frely link on", "frely link on --workspace ~/projects --days 30 --no-browser"],
    confirm: "Opens this computer to remote clients after a browser approval by the owner; do it only when the user asked for remote control.",
  },
  "device.permission": {
    examples: ["frely device permission request my-mac --resource ssh --reason 'deploy' --command 'ssh host'", "frely device permission request my-mac --resource path:~/projects/app --reason 'build' --mode week", "frely device permission wait K7 --then 'ssh host'"],
    confirm: "The owner approves on the web. Exit code 3 prints the approval link: show it to the user, then run `permission wait` in the background. Ask for the narrowest duration that works (once with a named command, else lease 15 minutes; window 12 hours; week 7 days; long-term authorization, Cloud up to 1 year; permanent is the owner's choice for a narrow folder only with a strong factor, and --mode permanent is sent as authorization). Confirm choices: A once, E lease, B window, F week, C authorization, D permanent. High-risk resources are capped at 7 days by the server (no long-term); report the actual mode the output names, not the one requested.",
  },
  "service.share.http": {
    examples: ["frely service share --type http --port 3000 --ttl 2", "frely service share --type http --port 3000 --visibility team --label preview", "frely service share --type http --port 3000 --ttl 8 --background --json"],
    confirm: "Publishes a local web service at its own address; the owner approves in the browser each time. Visitors sign in to Frely first; --visibility chooses who may open it: self (default), team, or link (anyone, no sign-in, only if the platform Owner allows public shares). Tell the user who can open it.",
  },
};

type CommandEntry = (typeof COMMANDS)[number];

function groupOf(command: CommandEntry): string {
  if (INTERNAL_IDS.has(command.id)) return "internal";
  return AGENT_GROUPS.find((group) => group.test(command.id))?.key ?? "internal";
}

/** One-line summaries where the first sentence of `purpose` does not read well alone. */
const SUMMARY_OVERRIDES: Readonly<Record<string, string>> = {
  vault: "Bitwarden vault: site logins and secure notes",
  "model.serve": "Keyless model endpoint on 127.0.0.1",
  "model.status": "List model endpoints",
  "model.stop": "Stop a model endpoint and revoke its key",
  "agent.setup": "Give pi, codex or claude-code the Frely Skill, and optionally a Frely key",
  "agent.run": "Run one task in pi, codex or claude-code inside the sandbox",
  "agent.start": "Run a local Agent (downloads it first when needed)",
  "task.list": "List your cloud tasks",
  "task.show": "Show a cloud task and its plan",
  "task.add": "Create a cloud task with an optional plan",
  "task.update": "Change or archive a cloud task",
  "task.plan": "Replace the steps not yet started",
  "task.step": "Add or edit one step",
  logout: "Remove login and stop the MCP background service",
  "item.update": "List items with newer versions, or update one",
  "item.publish": "Publish a Skill folder as a new version",
  "item.run": "Run an item's encrypted paid script in the sandbox",
  "item.install": "Install a Prompt or Skill from the marketplace",
  "item.subscribe": "Keep a Skill updated on your devices (stable/beta)",
  "item.unsubscribe": "Stop keeping a Skill updated",
  "item.subscriptions": "List, sync or confirm Skill subscriptions",
  "item.config-setup": "Fill in a Skill's declared saved-data fields",
  "item.config-sync": "Sync Skill configs between devices (encrypted)",
  "item.sync": "Sync your own Skills between devices (push/pull)",
  "item.call": "Send a request to an installed Agent, or call a remote MCP tool (may be billed)",
  "link.on": "Enable, renew or start remote control of this computer; prints the MCP URL",
  "link.proxy": "Show, save or remove the proxy the command sandbox uses",
  "app.update": "Update the Frely App",
  doctor: "Show sign-in, installation, update and connection status (read-only)",
  "item.tools": "List a marketplace MCP's tools and schemas",
  "item.trust": "Mark an installed item as reviewed, or check it with --check",
  "item.status": "Show where an installed item is, and an Agent's Key budget",
  "item.recheck": "Check this computer against what a Skill declares it needs",
  "service.list": "List every share on this computer (all types, pending included)",
  "device.edit": "Write a device file from a local file or a JSON patch",
  "file.put": "Share a file or image as a link to send",
  "file.drop": "Receive a file from a machine without Frely",
  "file.get": "Fetch a shared file",
  "file.list": "List, delete or share your files",
  "link.local.list": "List local MCP servers that remote clients could use",
  "app.status": "Show whether the Frely App is installed and running",
  "link.computer.status": "Computer-use block and runtime state",
  "link.computer.runtime": "Show/switch OCU runtime",
  "doctor.computer": "Check computer-use permissions",
  "link.computer.on": "Lift the local computer-use block (drivers are externally installed)",
  "link.workspace.add": "Add a workspace directory for this device",
};

function firstSentence(text: string, max = 72): string {
  const sentence = (text.split(/\.\s|\s\(|;\s|:\s/u)[0] ?? text).replace(/[.:;,]$/u, "");
  if (sentence.length <= max) return sentence;
  const cut = sentence.slice(0, max - 1);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), 40))}…`;
}

export type AgentHelpView = { readonly summary?: boolean; readonly all?: boolean; readonly name?: string };

/**
 * `agentHelp()` is the full contract. `{ summary: true }` is a short index (one `id [effect] summary` line per command, grouped) for choosing a command;
 * `{ name }` returns the full entries of one command (`item.call`) or group (`item`, `agents`, `link`) with examples and
 * confirmation notes. An unknown name returns `{ ok: false }` with the names that exist.
 */
export function agentHelpView(view: AgentHelpView = {}): { readonly ok: boolean; readonly value: unknown } {
  const base = { schemaVersion: "frely.cli.agent-help.v1", cliVersion: VERSION };
  if (view.name !== undefined) {
    const name = view.name;
    const matches = COMMANDS.filter((command) => command.id === name || command.id.startsWith(`${name}.`) || groupOf(command) === name);
    if (matches.length === 0) {
      const known = [...AGENT_GROUPS.map((group) => group.key), "internal"];
      return { ok: false, value: { ok: false, error: `Unknown command or group: ${name}`, known, hint: "frely help --agent --json --summary" } };
    }
    return {
      ok: true,
      value: { ...base, query: name, commands: matches.map((command) => ({ ...command, group: groupOf(command), ...DETAILS[command.id] })) },
    };
  }
  if (view.summary === true) {
    const keys = view.all === true ? [...AGENT_GROUPS.map((group) => group.key), "internal"] : AGENT_GROUPS.map((group) => group.key);
    const groups = keys.map((key) => ({
      key,
      title: AGENT_GROUPS.find((group) => group.key === key)?.title ?? "Internal (services)",
      commands: COMMANDS.filter((command) => groupOf(command) === key).map((command) => `${command.id} [${command.effect}] ${SUMMARY_OVERRIDES[command.id] ?? firstSentence(command.purpose)}`),
    })).filter((group) => group.commands.length > 0);
    return {
      ok: true,
      value: {
        ...base,
        view: "summary",
        instructions: agentHelp().instructions,
        groups,
        detail: "frely help --agent --json <command id or group key> prints full usage, examples and confirmation notes; without a name and --summary it prints everything.",
      },
    };
  }
  return { ok: true, value: agentHelp() };
}

// Human menu help, following the cli-menu-design rule: a command with
// subcommands lists its options (name + one-line summary, no parameter
// syntax); a leaf command lists its parameters only under `-h`/`--help`.
// The full machine-readable contract stays in `frely help --agent --json`.
type MenuNode = {
  readonly name: string;
  readonly summary: string;
  readonly children?: readonly MenuNode[];
  /** Has a default action when run bare, plus subcommands (`doctor`, `result`). Bare runs the default; `-h` lists parameters and options. */
  readonly hybrid?: boolean;
  /** Usage line(s) when COMMANDS has no entry with this path as its id. */
  readonly usage?: string;
  readonly note?: string;
};

const leaf = (name: string, summary: string, usage?: string, note?: string): MenuNode =>
  ({ name, summary, ...(usage === undefined ? {} : { usage }), ...(note === undefined ? {} : { note }) });
const menu = (name: string, summary: string, children: readonly MenuNode[], extra?: Partial<MenuNode>): MenuNode =>
  ({ name, summary, children, ...extra });

const LOCKED_USE_CHILDREN: readonly MenuNode[] = [
  leaf("enable", "Enable Locked Use (needs an administrator approval)", "frely {parent} enable [--json]"),
  leaf("disable", "Disable Locked Use", "frely {parent} disable [--json]"),
  leaf("status", "Show Locked Use state", "frely {parent} status [--json]"),
];

const MENU: readonly MenuNode[] = [
  leaf("login", "Sign in to your Frely account"),
  leaf("logout", "Remove login and stop the MCP background service"),
  menu("doctor", "Check sign-in, installation and connection (read-only)", [
    menu("computer", "Check computer-use permissions", [
      menu("locked-use", "Locked Use: computer use while the screen is locked", LOCKED_USE_CHILDREN, { hybrid: true, usage: "frely {path} enable|disable|status [--json]" }),
    ], { hybrid: true, usage: "frely doctor computer [--json | --guide | --open-settings [accessibility|screen-recording|all]]" }),
    leaf("agent", "Check which agents are installed on this computer"),
  ], { hybrid: true }),
  menu("self", "Update or remove the frely program itself", [
    leaf("update", "Update to the latest stable release"),
    leaf("uninstall", "Remove Frely from this computer"),
  ]),
  menu("agent", "Agents on this computer", [
    leaf("list", "List agents on this computer and local Agents"),
    leaf("status", "Is an agent installed, which version, what it can do"),
    leaf("run", "Run one task in an agent, inside the Frely sandbox"),
    leaf("setup", "Give an agent the Frely Skill, optionally a Frely key"),
    leaf("start", "Run a local Agent (downloads it first when needed)"),
    leaf("stop", "Stop a local Agent"),
    leaf("logs", "Show a local Agent's logs"),
    leaf("remove", "Remove a local Agent"),
    leaf("key", "Save or clear the key local Agents use"),
  ]),
  menu("task", "Your cloud tasks, and tasks run on this computer", [
    leaf("list", "List your cloud tasks"),
    leaf("show", "Show a cloud task and its plan"),
    leaf("add", "Create a cloud task with an optional plan"),
    leaf("update", "Change a cloud task", "frely task update <taskId> [--title <text>] [--description <text>] [--status open|in_progress|done|cancelled|archived] [--tag <tag>]... [--json]"),
    leaf("archive", "Archive a cloud task", "frely task archive <taskId>"),
    leaf("plan", "Replace the steps not yet started"),
    menu("step", "Add or edit one step of a cloud task", [
      leaf("add", "Add a step", "frely task step add <taskId> <instruction> [--device <id>] [--executor pi|codex|claude-code] [--json]"),
      leaf("update", "Edit a step", "frely task step update <taskId> <stepId> [--instruction <text>] [--device <id>] [--executor pi|codex|claude-code] [--status pending|succeeded|failed|skipped|cancelled] [--result <text>] [--json]"),
    ]),
    menu("condition", "Run a cloud task when a script condition is met", [
      leaf("add", "Add a condition check", "frely task condition add <taskId> --script <file> --device <id> --every <minutes> [--json]"),
    ]),
    leaf("schedule", "Schedule a cloud task on a cron expression"),
    menu("local", "Tasks defined and run on this computer", [
      leaf("add", "Define a local task"),
      leaf("start", "Run a local task now"),
      leaf("stop", "Stop a running local task", "frely task local stop <name>"),
      leaf("schedule", "Schedule, pause or clear a local task's cron"),
      leaf("list", "List local tasks"),
      leaf("show", "Show a local task"),
      leaf("approve", "Approve what a local task may use"),
      leaf("remove", "Remove a local task"),
      leaf("handled", "Mark a run as handled"),
    ]),
    menu("reminders", "Link cloud tasks to Apple Reminders (macOS)", [
      leaf("setup", "Set up the Reminders link", "frely task reminders setup [--json]"),
      leaf("status", "Show the Reminders link state", "frely task reminders status [--json]"),
      leaf("sync", "Sync cloud tasks to Reminders now", "frely task reminders sync [--json]"),
      leaf("off", "Turn the Reminders link off", "frely task reminders off [--json]"),
    ]),
  ]),
  menu("result", "Read the latest run (bare), or list and cancel runs", [
    leaf("list", "List runs"),
    leaf("cancel", "Cancel a run"),
  ], { hybrid: true }),
  menu("item", "Marketplace items: Skills, Prompts and Agents", [
    leaf("install", "Install a Prompt or Skill from the marketplace"),
    leaf("update", "List items with newer versions, or update one"),
    leaf("subscribe", "Keep a Skill updated on your devices (stable/beta)"),
    leaf("unsubscribe", "Stop keeping a Skill updated"),
    leaf("subscriptions", "List, sync or confirm Skill subscriptions"),
    leaf("config-setup", "Fill in a Skill's declared saved-data fields"),
    leaf("config-sync", "Sync Skill configs between devices (encrypted)"),
    leaf("sync", "Sync your own Skills between devices (push/pull)"),
    leaf("publish", "Publish a Skill folder as a new version"),
    leaf("trust", "Mark an installed item as reviewed, or check it"),
    leaf("tools", "List a marketplace MCP's tools and schemas"),
    leaf("call", "Send a request to an installed Agent, or call a remote MCP tool"),
    leaf("status", "Show where an installed item is, and an Agent's Key budget"),
    leaf("recheck", "Check this computer against what a Skill needs"),
    leaf("remove", "Remove an installed item or Agent"),
    leaf("config", "Show or write an installed MCP's client config"),
  ]),
  menu("device", "Control your other Frely devices", [
    leaf("list", "List devices, online state, and their workspaces"),
    leaf("add", "Print setup for a new device", "frely device add [--prefill]"),
    leaf("run", "Run a command on a device"),
    leaf("ps", "Background commands on a device"),
    leaf("logs", "Output of a background command"),
    leaf("kill", "Stop a background command"),
    leaf("read", "Print a device file"),
    leaf("ls", "List a device folder (bare: the workspace roots)"),
    leaf("grep", "Search device files for text"),
    leaf("edit", "Write a device file from a local file or a JSON patch"),
    menu("permission", "Ask a device owner for a permission, or confirm one", [
      leaf("request", "Request a permission on a device",
        "frely device permission request <device> --resource <name> --reason <text> [--command <text>] [--cwd <dir>] [--mode once|lease|window|week|authorization|permanent]",
        "Durations (default is the narrowest): once = this command only; lease = 15 minutes; window = 12 hours; week = 7 days; long-term = authorization or permanent (owner's choice, strong factor). High-risk resources are capped at 7 days by the server (no long-term)."),
      leaf("confirm", "Finish an approval by authenticator or emailed code",
        "frely device permission confirm <code> [A|B|C|D|E|F]",
        "Confirm choices: A once, E lease (15 minutes), B window (12 hours), F week (7 days), C authorization (long-term), D permanent (long-term, narrow folder only)."),
      leaf("wait", "Wait for an approval, then optionally run a command",
        "frely device permission wait <short code> [--then '<command>'] [--timeout <s>]"),
    ]),
  ]),
  menu("file", "Share and receive files as links", [
    leaf("put", "Share a file or image as a link to send"),
    leaf("drop", "Receive a file from a machine without Frely"),
    leaf("get", "Fetch a shared file"),
    leaf("list", "List your shared files"),
    leaf("rm", "Delete a shared file", "frely file rm <id>"),
    leaf("share", "Change who can open a shared file's link", "frely file share <id> --scope self|team|link [--json]"),
  ]),
  menu("link", "Let others control this computer", [
    leaf("on", "Enable, renew or start remote control; prints the MCP URL"),
    leaf("off", "Turn remote control off and lock it on this computer"),
    leaf("status", "Show remote-control status"),
    menu("workspace", "Workspace folders remote clients may use", [
      leaf("list", "List workspace folders"),
      leaf("add", "Add a workspace folder (bare: current directory)"),
      leaf("remove", "Remove a workspace folder"),
    ]),
    menu("local", "Local MCP servers shared with remote clients", [
      leaf("list", "List local MCP servers"),
      leaf("add", "Add a local MCP server"),
      leaf("remove", "Remove a local MCP server"),
    ]),
    menu("computer", "Computer use on this computer", [
      leaf("on", "Lift the local computer-use block (external drivers)"),
      leaf("off", "Block computer use on this computer"),
      leaf("status", "Computer-use block and runtime state"),
      menu("runtime", "Show or switch the computer-use runtime", [
        menu("use", "Switch runtime", [
          leaf("managed", "Removed: prints external install guidance", "frely link computer runtime use managed"),
          leaf("external", "Use an externally installed runtime", "frely link computer runtime use external [--path <binary>]"),
        ]),
      ], { hybrid: true }),
      menu("locked-use", "Locked Use: computer use while the screen is locked", LOCKED_USE_CHILDREN, { hybrid: true, usage: "frely {path} enable|disable|status [--json]" }),
    ]),
    leaf("proxy", "Show, save or remove the sandbox proxy (bare: show)"),
    leaf("tunnel", "Forward a loopback port inside the command sandbox"),
  ]),
  menu("service", "Services this computer shares", [
    leaf("share", "Share a service, web page, folder, task or model",
      "frely service share --type mcp|a2a (--port <n> | --url <http(s)://host:port>) [--label <text>] [--background] [--json]\n"
      + "frely service share model [ollama|openai-compatible] [--url <http://host:port/v1>] [--models <a,b>] [--name <text>] [--json]\n"
      + "frely service share --type http --port <n> [--ttl <hours>|<days>d] [--visibility self|team|link] [--label <text>] [--rewrite-host] [--background] [--json]\n"
      + "frely service share --type folder <path> [--ttl 8h|24h|2d..30d] [--visibility self|team|link] [--label <text>] [--background] [--json]\n"
      + "frely service share --type task <name> [--workspace none|read|worktree] [--description <text>] [--charge-my-credit]"),
    leaf("list", "List every share on this computer"),
    leaf("stop", "Stop a share"),
    leaf("remove", "Remove a share"),
  ]),
  menu("model", "Model endpoint without a key", [
    leaf("serve", "Serve a keyless model endpoint on 127.0.0.1"),
    leaf("status", "List model endpoints"),
    leaf("stop", "Stop a model endpoint and revoke its key"),
  ]),
  menu("provider", "Model providers for this computer's tasks", [
    leaf("add", "Register a model provider"),
    leaf("list", "List providers"),
    leaf("remove", "Remove a provider"),
    leaf("key", "Save or clear a provider's key"),
  ]),
  menu("app", "The Frely App", [
    leaf("install", "Install the Frely App"),
    leaf("open", "Open the Frely App"),
    leaf("status", "Show whether the Frely App is installed and running"),
    leaf("update", "Update the Frely App"),
    leaf("uninstall", "Uninstall the Frely App"),
  ]),
  menu("vault", "Bitwarden vault: site logins and secure notes", [
    leaf("login", "Log in to Bitwarden", "frely vault login [--server <url>]"),
    leaf("status", "Show vault login state", "frely vault status"),
    leaf("lock", "Lock the vault", "frely vault lock"),
  ]),
  menu("api", "Account operations and FrelyMCP tools", [
    leaf("list", "List the operations and tools on offer", "frely api list [--group <group>] [--json]"),
    leaf("describe", "Describe one operation or tool", "frely api describe <name>"),
    leaf("call", "Call an operation or tool by name", "frely api call <name> [--json '<object>' | --input <file>] [--out <file>] [--wait]"),
  ]),
  leaf("help", "Show this menu, a command's parameters, or the Agent contract",
    "frely help [<command> ...] | frely help --agent --json [--summary | <command or group>]"),
];

/** Commands that exist but are not menu options (service entries, hidden verbs). They keep working; they are not listed. */
const HIDDEN_CHILDREN: Readonly<Record<string, readonly string[]>> = {
  "": ["mcp", "network", "ssh-proxy", "acp-run"],
  self: ["sync-computer-runtime"],
  agent: ["supervise"],
  item: ["run", "__worker"],
  "task local": ["__worker", "workshop"],
  "link computer": ["mcp"],
  // Removed command: not listed, but still answers explicitly instead of unknown-command.
  link: ["desktop"],
};

function findNode(path: readonly string[]): MenuNode | undefined {
  let nodes: readonly MenuNode[] = MENU;
  let node: MenuNode | undefined;
  for (const name of path) {
    node = nodes.find((candidate) => candidate.name === name);
    if (node === undefined) return undefined;
    nodes = node.children ?? [];
  }
  return node;
}

function commandEntry(path: readonly string[]) {
  return COMMANDS.find((command) => command.id === path.join("."));
}

function optionsList(children: readonly MenuNode[]): string {
  const width = Math.max(...children.map((child) => child.name.length));
  return children.map((child) => `  ${child.name.padEnd(width)}  ${child.summary}\n`).join("");
}

function menuText(path: readonly string[], node: MenuNode | undefined): string {
  const children = node?.children ?? MENU;
  const prefix = path.length === 0 ? "frely" : `frely ${path.join(" ")}`;
  let text = `Usage: ${prefix} <command>\n\nCommands:\n${optionsList(children)}`;
  text += `\nRun '${prefix} <command> -h' for a command's parameters.\n`;
  if (path.length === 0) text += "Machine-readable contract for Agents: frely help --agent --json [--summary | <command or group>]\n";
  if (path.join(" ") === "link") {
    text += "\nRemote control lets other clients (HTTP MCP clients with OAuth, frely device run from another computer, hosted Agents) use this computer. "
      + "Run frely link on on the computer to control; it asks for browser approval the first time, then prints the MCP URL to add to ChatGPT, Claude Code on another computer, or another HTTP MCP client. "
      + "Status: frely link status; diagnostics: frely doctor. frely link off turns remote control off and locks it on this computer; only frely link on here turns it on again.\n";
  }
  return text;
}

function leafText(path: readonly string[], node: MenuNode): string {
  const entry = commandEntry(path);
  const usage = (node.usage ?? entry?.usage ?? `frely ${path.join(" ")}`)
    .replaceAll("{parent}", path.slice(0, -1).join(" ")).replaceAll("{path}", path.join(" "));
  let text = `Usage: ${usage.split("\n").join("\n       ")}\n\n${node.summary}.\n`;
  const examples = DETAILS[path.join(".")]?.examples;
  if (examples !== undefined && examples.length > 0) text += `\nExamples:\n${examples.map((example) => `  ${example}\n`).join("")}`;
  if (node.note !== undefined) text += `\n${node.note}\n`;
  return text;
}

function helpText(path: readonly string[], node: MenuNode | undefined): string {
  if (node === undefined) return menuText(path, undefined);
  if (node.children === undefined) return leafText(path, node);
  if (node.hybrid !== true) return menuText(path, node);
  // Hybrid: its own parameters first, then the options under it.
  return `${leafText(path, node)}\nCommands:\n${optionsList(node.children)}\nRun 'frely ${path.join(" ")} <command> -h' for a command's parameters.\n`;
}

export function cliUsage(): string {
  return menuText([], undefined);
}

/** Menu for a group named by dotted id (`task.local`); unknown groups keep the old usage listing. */
export function subcommandUsage(group: string): string {
  const path = group === "computer" ? ["link", "computer"] : group.split(".");
  const node = findNode(path);
  if (node?.children !== undefined) return menuText(path, node);
  const prefix = `${group}.`;
  const lines = COMMANDS.filter((command) => command.id.startsWith(prefix)).map((command) => `  ${command.usage}\n`);
  return `Usage:\n${lines.join("")}`;
}

export function linkUsage(): string {
  return menuText(["link"], findNode(["link"]));
}

export type MenuResolution = { readonly text: string; readonly exitCode: number; readonly stderr?: boolean };

/**
 * Resolve the menu/help layer before command dispatch. Returns undefined when
 * the arguments are a real command invocation to run as before.
 * - Bare menu command, or `-h`/`--help`/`help` right after a command path:
 *   list options (menu) or parameters (leaf), exit 0.
 * - Unknown subcommand under a menu: name it, list the options, exit 2.
 * `-h` after `--`, or after a positional argument, belongs to the command
 * or its subprocess and is never intercepted.
 */
export function resolveMenu(args: readonly string[]): MenuResolution | undefined {
  if (args.length === 0) return { text: cliUsage(), exitCode: 0 };
  if (args[0] === "-h" || args[0] === "--help") return { text: cliUsage(), exitCode: 0 };
  if (args[0] === "help") {
    if (args.includes("--agent")) return undefined; // the machine-readable contract keeps its own flow
    const path = args.slice(1).filter((arg) => arg !== "-h" && arg !== "--help");
    if (path.length === 0) return { text: cliUsage(), exitCode: 0 };
    const node = findNode(path);
    if (node === undefined) return { text: `Unknown command: frely ${path.join(" ")}\n\n${cliUsage()}`, exitCode: 2, stderr: true };
    return { text: helpText(path, node), exitCode: 0 };
  }
  // Longest prefix that matches menu options.
  const path: string[] = [];
  let nodes: readonly MenuNode[] = MENU;
  let node: MenuNode | undefined;
  for (const arg of args) {
    const next = nodes.find((candidate) => candidate.name === arg);
    if (next === undefined) break;
    path.push(arg);
    node = next;
    nodes = next.children ?? [];
  }
  const rest = args.slice(path.length);
  if (rest.length === 0) {
    // Bare menu lists its options; a bare leaf or hybrid runs (or reports
    // its missing parameters) exactly as before.
    if (node === undefined || (node.children !== undefined && node.hybrid !== true)) {
      return { text: menuText(path, node), exitCode: 0 };
    }
    return undefined;
  }
  const first = rest[0]!;
  if (first === "-h" || first === "--help" || first === "help") {
    return { text: helpText(path, node), exitCode: 0 };
  }
  // Flags before `-h` still mean help (`frely login --browser -h`); a
  // positional before it means the `-h` is data for the command.
  const dashDash = rest.indexOf("--");
  const helpAt = rest.findIndex((arg) => arg === "-h" || arg === "--help");
  if (helpAt > 0 && (dashDash === -1 || helpAt < dashDash) && rest.slice(0, helpAt).every((arg) => arg.startsWith("-"))) {
    return { text: helpText(path, node), exitCode: 0 };
  }
  if (!first.startsWith("-") && (node === undefined || (node.children !== undefined && node.hybrid !== true))) {
    if ((HIDDEN_CHILDREN[path.join(" ")] ?? []).includes(first)) return undefined;
    const prefix = path.length === 0 ? "frely" : `frely ${path.join(" ")}`;
    return { text: `Unknown command: ${prefix} ${first}\n\n${menuText(path, node)}`, exitCode: 2, stderr: true };
  }
  return undefined;
}

/** `Run 'frely <path> -h' ...` hint for a usage error from the matched leaf, when it is not already there. */
export function helpHint(args: readonly string[], message: string): string | undefined {
  if (!/(^|\n)Usage: frely /u.test(message) || message.includes(" -h'")) return undefined;
  const path: string[] = [];
  let nodes: readonly MenuNode[] = MENU;
  for (const arg of args) {
    const next = nodes.find((candidate) => candidate.name === arg);
    if (next === undefined) break;
    path.push(arg);
    nodes = next.children ?? [];
  }
  if (path.length === 0) return undefined;
  return `Run 'frely ${path.join(" ")} -h' for parameters.`;
}
