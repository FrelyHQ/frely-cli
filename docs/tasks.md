# Tasks on this computer

`frely task` defines commands that run on this computer, by hand or on a cron schedule. The Frely command sandbox is the default.

```
frely task local add <name> [--cwd <dir>] [--net <site>]... [--env K=V]... [--timeout <seconds>] [--cron "<m h dom mon dow>" [--tz <zone>] [--catch-up once|skip]] [--replace] [--root | --local-user] (-- <command...> | --command-file <path>)
frely task local list | show <name> | remove <name>
frely task local schedule <name> (--cron "<m h dom mon dow>" [--tz <zone>] [--catch-up once|skip] | --pause | --resume | --clear)
frely task local approve <name>
frely task local approve <name> --root [--revoke]
frely task local approve <name> --local-user [--revoke]
frely task local start <name> [--wait [--wait-sec <n>]]
frely result list [<name>]                 # task runs and item calls share runs, result and cancel
frely result [<runId>|--last] [--wait [--wait-sec <n>]]
frely result [<runId>|--last] --log [--lines <n>] [--follow]
frely result cancel [<runId>|--last]
```

## How a run works

- **Its own worker.** `start` (and the schedule) creates a run record and starts a detached worker process. The run keeps going when the terminal closes, the command that started it is cut off, or the device's connection to Frely drops and reconnects. A run whose worker died (reboot, kill) is reported as `interrupted`.
- **Sandbox.** The command can write its folder (`--cwd`) and the temp folder, cannot read credential folders, and can reach only the sites given with `--net`, each approved by the owner through an approval link (`frely task local approve`; a schedule uses only the sites approved when it fires). A computer that cannot sandbox (Windows, Linux without bubblewrap) refuses to run sandboxed tasks.
- **A fixed copy.** A sandboxed run uses the definition as it was when it started. Definitions, run records and logs live under `~/.config/frely/tasks`, outside the sandboxed task folder. An approved local-user task checks the current definition again before launching.
- **Result.** Status, exit code and the end of the log. `result --wait` waits at most 100 seconds; call it again if the run is still going.
- **Limits.** At most 8 runs at the same time on a computer (`FRELY_TASK_MAX_CONCURRENT` lowers or raises it, 1 to 64). Runs and logs are kept for 14 days; a log is capped at 8 MiB.

## Schedules

Five cron fields in an IANA time zone (default: this computer's). When both day-of-month and day-of-week are restricted, either matching is enough. The background service (`frely link on`) holds the clock. A slot missed while the computer was off or asleep runs once when the service is back, if it is at most a day old. A task still running from the last slot is skipped (a `skipped` run is recorded), not doubled. Use `--catch-up skip` to start only in the scheduled minute; use `--catch-up once` for the original behavior, which remains the default. Changing the cron without that flag preserves the existing choice.

## Local-user schedules (macOS and Linux)

For a plain local maintenance command that needs the current user's access to the computer but does not need root:

```sh
frely task local add my-maintenance --cwd /absolute/task/folder --cron "30 9 * * *" --catch-up skip --local-user -- /absolute/path/to/maintenance
frely task local approve my-maintenance --local-user
```

Review and approve the displayed command, working directory, timeout and schedule at your own terminal. This is a separate mode, off by default. Frely runs only from its local schedule, as your account, outside the sandbox, with a fixed environment. It supplies no remote inputs, credentials, models, or custom environment; it refuses sharing, manual starts and remote control. It does not use sudo. The operating system does not confine approved code to the task folder or approved network sites, so trust the code and all files it calls, including future changes.

Adding or replacing a task or changing the cron, time zone or catch-up policy requires approval of the new definition. Pause/resume without editing keeps approval. To stop future starts, pause the task or run `frely task local approve my-maintenance --local-user --revoke`; stop an in-flight run with `frely result cancel <runId>`.

The task folder and every existing file or folder the command names (such as `./job.sh`, `bash scripts/x.sh`, `node run.js`) must be outside the folders sandboxed FrelyMCP commands and tasks can write: the registered workspaces, the temp folders, the build-cache folders, `~/Frely/tasks`, the run work area and other tasks' folders. Frely refuses such a task when it is added, approved and before every run (the reason is in the service log and the run record). The approval also pins the sha256 of each file the command names; if one changes, the task stops with "An approved script changed since approval" until you review and approve it again. Files a script reaches indirectly (sourced or imported) are not pinned. A system program named by absolute path (for example `/bin/bash`) is pinned too, so an operating system update can require re-approval.

## Models

`--model <name>` gives the program a model through a local proxy: `OPENAI_BASE_URL`, `OPENAI_API_KEY` (a placeholder) and `FRELY_MODEL`. The program never holds a real key.

- **Registered here first.** `frely provider add --url http://192.168.1.20:3000/v1 --key-stdin` registers a model endpoint for this computer only (loopback, or a private network IP address; a network address is confirmed by typing yes in a terminal). Nothing is created on Frely's servers and no Provider slot is used. A task that asks for one of its models calls it directly: no relay, no Credit, and it works without Frely being reachable. The endpoint's key lives in this computer's secure storage.
- **Otherwise Frely.** Any other model goes to the Frely gateway with your API key (`frely agent key --api-key-stdin`), billed as usual.
- **Fallback.** `--fallback-model` names models to try, in order, only when the first cannot be started: unreachable, not offered there, or key rejected. A slow or poor answer never switches the model, and a model is never switched in the middle of a run.
- **Limits.** Each endpoint serves a limited number of calls at once, shared with callers that use a shared Provider: 1 for a model served on this computer, 6 for a network address or the gateway (`frely provider add --max-concurrent <n>` changes it). A task waits for a free slot; a remote buyer is told the endpoint is busy, so your own tasks go first.
- **Records.** A run records how many model calls it made and how many failed, on this computer only. Nothing is reported or billed for them.

## Agent tasks (`--agent`)

`frely task local add <name> --agent pi|codex|claude-code [--model <name>] [--cwd <git-folder>] -- <prompt>` defines a task whose prompt is run by a coding agent installed on this computer (`pi -p`, `codex exec`, `claude -p`). frely-cli does not install or embed an agent; `frely agent list` shows which are installed and `frely agent status <id>` prints the vendor's install command. `frely agent run <id> "<task>"` is the one-off form of the same thing.

- The prompt is sent on stdin and the agent runs inside the Frely command sandbox, which is the boundary of the run (the agent's own approval prompts and sandbox are off). It uses its own login and model settings; Frely holds none of them. `--model` is passed to the agent as given.
- The sandbox lets a run reach only the sites you approved: the agent's own service (`api.openai.com`, `api.anthropic.com`, ...) is asked for through an approval link the first time (`frely task local approve <name>`; `frely agent run` asks by itself).
- With `--agent` the task folder should be a git repository: the agent works in its own git worktree of it, so nothing is committed to your main branch or pushed. The result holds the agent's last answer and a short summary of the changes (`frely result`).
- `frely doctor agent` checks which agents are installed. `frely agent setup <id>` gives an agent the Frely Skill.

## Running a task as root (`--root`)

`frely task local add <name> --root -- <command...>` (or `--command-file <path>`, which reads the command text from a file, up to 16 KiB; any task can use it) defines a task that runs as root on this computer, outside the sandbox, after the owner approves it. macOS and Linux only; only for a plain script: it cannot be combined with `--env`, `--net`, `--model`, `--keep-alive` or an agent.

- **Approval.** `frely task local approve <name> --root`, run by the owner in a terminal on this computer (never inside the AI sandbox), prints the full text that will run as root and asks for `yes`. One privileged step then follows: the macOS administrator dialog, or `sudo` in the terminal on Linux. It writes a root-owned copy `<name>-<definition hash>.sh` (macOS `/Library/Application Support/Frely/root-tasks/`, Linux `/usr/local/lib/frely/root-tasks/`; the text travels inline, no file you can write is copied) and a sudoers rule `/etc/sudoers.d/frely-task-<name>` that lets your account run exactly that file, with no arguments and no password, checked with `visudo -cf` before it is moved into place. Approving again replaces the older copies.
- **What the pin covers.** The command text, nothing it calls. Files the text runs from places you can write (your home folder, a task folder, `/tmp`) are not protected: whoever can change them can run code as root. Keep a root task's text to commands in root-owned places, or put the whole script in the command (`--command-file`).
- **A run.** `sudo -n <pinned file>` with no arguments, in `/`, with a fixed environment (`PATH`, `LANG`, `HOME=/`, `TERM`), the usual timeout, log and run record. `$FRELY_TASK_INPUT` and the task's folder are not passed. If the pinned file for the current definition is missing (never approved, or the task changed) or sudo has no rule, the run fails and says to run the approve command. Schedules, `start` and the web controls work as for any task; none of them changes the definition, so the pin stays valid.
- **Revoke.** `frely task local approve <name> --root --revoke` removes the copies and the sudoers rule. `remove` and `add --replace` leave an approval in place and say so.
- **Not shared.** A root task cannot be shared as an A2A service: callers supply input.
- `list` and `show` tell whether a task runs as root and whether its current version is approved; the web report only carries that it runs as root.

## Sharing a task as an A2A service

`frely service share --type task <name> [--workspace none|read|worktree] [--description <text>] [--charge-my-credit]` registers the task as an A2A service (`task-<name>`) that the background service serves on `127.0.0.1` and connects to Frely through the same path as `frely service share --type a2a`.

- A caller sends only a text request (`message/send`). The runner, instructions, command, folder and workspace mode come from the approved definition; the Agent Card is generated from it.
- You approve the exact definition at a terminal on this computer. Any change to the task (or removing it) delists the share until you share it again.
- Agent tasks, `--workspace`: `none` (default) works in a one-time empty folder; `read` answers about the task folder without changing it; `worktree` uses a git worktree per call (nothing is committed to your main branch or pushed) and returns the answer plus a diff summary. After 10 calls whose changes you have not dealt with (`frely task local handled <runId>`), new worktree calls are answered busy.
- Only a model registered on this computer (`frely provider add`) is allowed. A task that uses a gateway model needs `--charge-my-credit`: each call then deducts model fees from your Credit.
- One call runs at a time and three wait; further calls get a busy answer and nothing is charged. A call that takes longer than 50 seconds returns a task id; poll it with `tasks/get`. Local tasks start first when the computer is full.
- A script task gets the request as `$FRELY_TASK_INPUT`.
- `frely service stop <id|label>` stops sharing (`frely service list` shows the id).

## Any other agent (`--acp`, `--launch`)

`frely task local add <name> --acp "<command>"` starts an agent that speaks the Agent Client Protocol over stdio; `--launch "<command>" [--resume-args="<args>"]` runs a command that reads the prompt on stdin and prints the answer (`{session}` in `--resume-args` is the agent's session id). Frely itself is the ACP client, inside the same sandbox as any task; the definition holds only how to start the agent. A sign-in request from the agent (ACP error `auth_required`) counts as a login failure.

## Letting the agent on this computer take orders

`frely task local add <name> --agent pi|codex|claude-code` without `--cwd` creates `~/Frely/tasks/<name>` (README.md, AGENTS.md, `.agents/skills`, `examples/`, `deps/`, `in/`, `out/`). `frely task local start <name> --workspace session` runs one trial round in a throwaway copy and prints the time, disk use and suggested limits. `frely service share --type task <name> --workspace session` checks the folder, suggests how many orders this computer can run at once and shares it: every buyer gets a conversation with their own copy, deleted when it ends. Per-order work happens in `~/Frely/.work` (move it with `FRELY_WORK_DIR`), which FrelyMCP cannot read or write.
