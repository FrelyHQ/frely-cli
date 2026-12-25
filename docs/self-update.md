# CLI self-update

Status: implemented and verified on macOS 2026-09-17. Approved command simplification and Windows manual-update scope are included.

## User contract

- `frely self update` is the only update command. No check, version, force, channel or JSON switches.
- `frely doctor` checks the installed version, installation source and latest stable release. `doctor --json` provides structured diagnostics. Release lookup has a deadline; an unavailable release source is informational and does not break offline diagnostics.
- Update the installation being executed, using its original distribution and prefix. Do not migrate npm, Bun or standalone installations, change PATH, edit project dependencies or repair a package manager's global lockfile.
- macOS/Linux perform supported updates. Windows prints an installation-specific PowerShell command; no replacement helper, scheduled update task or new resident updater.
- Source checkouts, local links, temporary runners, unidentified installations, and mismatched background-service paths are not changed. Explain the appropriate manual action.
- Resolve one stable version and pin all downloads/install commands to it. Equal/newer installed versions are no-ops. Verify standalone SHA-256 and startup before replacement. Preserve an old standalone copy until startup succeeds. Package-manager recovery is best effort, not an atomic rollback.

## Service behavior

Preserve credentials, device identity, MCP URL, authorization expiry, workspace and Provider configuration. Restart only a previously active matching service. A stopped/uninstalled service stays stopped/uninstalled. Do not run MCP setup or renew as part of an update.

Already-running managed macOS/Linux services also detect external updates of their own supported installation. They observe stable local file metadata twice, verify the replacement CLI starts, and exit after work and buffered output drain so the existing supervisor loads the replacement. Running calls and managed processes defer this switch without blocking new control calls. The watcher never installs software, edits a service definition, enables a stopped service, or moves between installation paths. It does not run in foreground or source/link installations; Windows remains manual.

Both paths share the maintenance gate. Automatic refresh cannot release the explicit upgrader's gate, and the private endpoint returns busy when automatic refresh owns the gate. Runtime observations advertise refresh support; doctor distinguishes an automatic switch pending completion from a legacy runtime needing manual maintenance.

POSIX services expose a private, process-specific local maintenance socket. The update holds a connection while the service rejects new requests and waits for existing work to finish. Running managed processes or a timeout cancel the update without stopping the service. Closing the maintenance connection resumes admission. This does not add a resident process.

Old services without maintenance support, foreground services and update requests inside the MCP execution being maintained require a local-terminal action. Do not introduce asynchronous remote update jobs. Report the limitation instead of killing the caller or existing work.

Report installation, service startup/version, and Relay connectivity separately. Do not roll back a working installation solely because the network is offline or authorization expired. Add CLI version, launch path and start time to runtime diagnostics. Windows guidance includes the prior service state and tells users to finish work before restarting.

## Verification

Cover installation ownership and custom prefixes; source/link/npx protection; pinned version resolution; checksum failure; startup failure and standalone restore; package-manager failures; maintenance admission and busy processes; active/stopped service restoration; doctor offline behavior; CLI argument rejection. Run type checks, tests and build. Native Windows replacement is outside scope because Windows emits commands only.

## Verification results

- TypeScript check/build and 124 tests passed.
- macOS arm64: packed npm installation, custom-prefix detection, standalone build/startup, and installer checksum rejection passed.
- Windows: generated PowerShell command, original package manager/prefix, quoting and no-mutation behavior tested; commands were not executed on a Windows host.
- Linux: service-command parsing and maintenance behavior covered by tests; native systemd lifecycle remains a platform acceptance check.
- No production installation or live Device Relay service was upgraded during verification. No release was published.

## Seamless service refresh follow-up

Worktree branch: `feat/seamless-service-update-20260917`, based on the committed self-update implementation. No production service is restarted by development or verification.

The first transition from a runtime without refresh support still requires the legacy maintenance procedure. Support becomes active when the updated runtime starts. An installation update does not extend authorization, repair expired OAuth, preserve managed process handles after restart, or promise uninterrupted transport. Unknown-outcome writes are never replayed.

Verification covers stable/partial package replacement, startup rejection, active requests and managed processes, manual stop during verification, maintenance ownership contention, overlapping polls, and runtime diagnostic guidance. Native platform service activation is a separate acceptance check.

Follow-up verification: TypeScript check/build and all 134 tests passed. macOS arm64 standalone compilation and smoke passed without Node/npm/Bun on PATH. No live LaunchAgent, systemd unit, production installation, or active MCP connection was restarted; native Linux/Windows lifecycle acceptance was not performed.

## Networks without GitHub

GitHub Releases publish each executable as `<asset>.gz` (the `.sha256` and `.sha256.sig` are those of the decompressed file); `frely self update` downloads the `.gz` (80 MB limit), decompresses it with a 200 MB output limit, and falls back to the plain file for releases published before gzip assets. Standalone installations look up the latest stable version on GitHub Releases. When GitHub fails (lookup, download, checksum, startup check), the update falls back to the npm package `@frelyhq/cli-<platform>` of the same version: its version comes from `<registry>/<package>/latest` and its tarball holds the executable and `.sha256`. Before downloading, `frely self update` (and the installers) read the first ~2 MB from GitHub and npmmirror in parallel (4 s budget) and try the faster one first; a source that delivers nothing counts as failed, and if both fail the order below is used. `FRELY_INSTALL_SOURCES` set skips the probe. npmjs is never probed and always last. Registries are tried in order: `https://registry.npmmirror.com` (mainland China CDN, syncs from npmjs) then `https://registry.npmjs.org`. Every source is checked against its own checksum and a failed source never mixes files with the next one. If all three version lookups fail, the error reports the reason for each source, such as a timeout, an HTTP status, or a network error code. npm and Bun installations are unchanged. The release workflow publishes the platform packages after the GitHub Release and asks npmmirror to sync them.

## Automatic updates while idle

There is no automatic updater. The owner can press Upgrade next to a computer's version number in the Frely web console: the service then looks up the latest stable release, verifies its offline release signature (a missing or wrong signature refuses the update), waits until it is idle (no calls, no managed processes) and swaps the files of a standalone installation (on Windows the running `frely.exe` is renamed aside, the verified one put in place, and a detached helper starts the scheduled task again after the old process exits). If Windows will not let the running `frely.exe` be renamed (security software, another program holding it), the verified executable is kept as `frely.exe.new` with a marker in `~/.config/frely/update-pending`, and the next start of the background service (a sign-in or a restart) finishes the swap after re-checking the file's checksum and version; the console shows "pending restart" until then. Package-manager installations are not driven remotely: the console shows the manual command. Nothing is checked or installed on a schedule, and a leftover `~/.config/frely/auto-update` file from older versions is deleted at start.


## Remote `frely self update` through MCP

A client that runs exactly `frely self update` (no arguments, no shell syntax) through the device's MCP does not run that command at all. The managed service answers it itself: it starts the same `Upgrader` the web Upgrade button uses (outside the command sandbox, offline release signature required, standalone installations only), retrying for about 30 s while the calling request still holds the maintenance gate. The installation watcher or the Windows restart then switches the service over, so nobody logs in or restarts anything and no sandbox grant or passkey is involved. Package-manager, foreground and source installations fall through to the ordinary command.

## Dead login: refuse before restarting

When the background service is running, `frely self update` first renews this computer's login. The daemon serves on the device MCP authorization, a separate credential from the account login, so a login that can no longer be renewed (`reauthorization_required`) does not block the update while that grant is still valid. With no valid grant to serve on, the update stops before changing anything and tells the owner to run `frely login`. Network or server outages do not block the update. If the new service cannot be verified after the restart, the message now includes its last error and, for a login error, the recovery steps.
