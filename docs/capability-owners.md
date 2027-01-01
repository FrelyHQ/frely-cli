# Capability owners

Each capability below has one implementation. Before adding code that does something on this list, use the owner. Add a new capability to the table in the same change that introduces it. If an owner cannot do what you need, extend the owner instead of writing a second version beside it.

| Capability | Owner | Notes |
| --- | --- | --- |
| Account sign-in (browser device code, email code, resuming a stopped login) | `src/auth.ts` (`loginDevice`, `finishDeviceLogin`, `resumeDeviceLogin`, `initEmailDeviceLogin`) | Produces the basic account session only. It cannot control devices or call account tools. |
| Controlling devices and calling FrelyMCP or account tools (`frely device list/run/read/edit/permission`) | `src/controller/client.ts` (`openController` on the login's MCP side token, calls, exit codes); the token is minted and refreshed by `src/auth.ts` | One `frely login` per computer carries both audiences; `frely logout` disconnects this machine. New commands that control other devices call `openController`. Account (Cloud) tools run on this computer's own login in `src/cloud/direct.ts` (the machine id header makes the server apply this computer's approved groups); an account write never goes through a controller connection (API layering, L1 above the controller). Do not add another OAuth client, loopback listener or token store. |
| Authorizing this computer as a controlled device (device MCP grant) | `src/mcp-authorization.ts` | A different direction from the controller: this computer is the one being controlled. |
| Which Frely instance this computer talks to (gateway, MCP, approval origin, installer host, passkey relying party) | `src/instance.ts` (`resolveInstanceEndpoints`, `isInstanceUrl`, `trustAnchor`); the login keeps the relay's `/.well-known/frely` document (`currentInstance`, `requireLogin().config.instance` in `src/auth.ts`) | Never compare a hostname to `frely.cloud` elsewhere. Credentials and trust records are only held to the instance the account is logged in to. |
| Storing credentials | `src/credential-store.ts` and its `credential-*.ts` backends | Documented in `docs/credential-storage.md`. Callers choose a service name and never touch files or the keychain directly. |
| Device registration and calls to the relay | `src/device/control.ts` (`ensureDevice`, `relayFetch`) | |
| Opening a verification link in the browser | `src/auth.ts` (`openVerificationUrl`) | Honors `--no-browser` and `FRELY_NO_BROWSER`. |
| Waiting for an owner approval and then continuing | `src/controller/client.ts` (approval outcome, exit code 3) and `frely device permission wait` | The one wait is `waitForApproval` in `src/controller/approval-wait.ts` (`approval` action=status with wait=true, by short code or approvalCode); `frely device permission wait` and local Agent site approvals use it. Account tool calls on the login (`frely api call --wait`, Cloud item commands) have no controller to ask, so `callUntilApproved` in `src/cloud.ts` repeats the same call until the owner approves. Do not add a third loop. |
| Running commands in the sandbox | `src/runtime/sandbox.ts`, `src/runtime/process-manager.ts` | |
| File transfer between devices | `src/runtime/transfer.ts` | |
| Public link to a local web page | `src/share/` | |
| Sharing a model or service | `src/provider/` | |

`src/boundary.test.ts` already keeps the controller and the controlled side from importing each other. Keep new code on the right side of it.
