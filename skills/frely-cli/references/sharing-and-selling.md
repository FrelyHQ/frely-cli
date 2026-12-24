# Sharing and Selling a Capability

Read when previewing a dev server or sharing files/folders with the user, or when setting up an agent task that takes orders from other people.

## Previewing a dev server for the user

When you start a dev server for the user to look at (the log says `Local: http://localhost:3000`, or similar), give them a Frely link instead of a localhost address they may not be able to open. The unified `port_share` device tool is the way when you have it; it also shares a workspace folder read-only (`type=folder`, path relative to the workspace), a loopback model server (`type=model`), and lists/stops every share (`action=list|stop`). Agents may only name loopback ports and workspace folders; an MCP/A2A service on a loopback port can be proposed the same way (`type=mcp|a2a`, probe first) and is registered only after the owner approves the exact target and label.

1. Take the port from the server's own log. Never guess a port, and never share a port you did not start for this task.
2. Probe first: `port_share` with `action=probe, type=http, port=<port>`. Then `action=share` with the same port (add `ttlHours` or `visibility=team|link` only if the user asked; defaults are 8 hours and owner-only).
3. Share returns `status=pending_approval` with an `approvalUrl` at once: give that link to the user and ask them to approve it in their browser. Then poll `port_share action=list` until the share is active (list rows are `active` or `inactive`, with `reason` such as `pending_approval`, `denied` or `expired`). If the relay session limit was full when the owner approved, the share is saved `inactive` with `reason=session_limit`: it did not fail, and the owner can stop an active share and activate it from the sharing list on the Frely web page with no new approval. Do not share the same target again while it is pending, inactive or active; a repeat returns the existing share.
4. Give the user the active share's `url` and say who can open it (default: only the owner, after signing in to Frely) and when it expires. The link works only while the dev server and this computer are online.
5. Without the `port_share` tool, run `frely service share --type http --port <port> --background --json` (a folder: `--type folder <path> --background --json`). Frely prints an approval link when the owner has not approved yet: show it to the user and keep waiting; the command continues by itself. Use `--background`: without it the share stops when the command ends, and inside the command sandbox frpc may not connect at all. `frely service list` shows every share type and `frely service stop <id|label>` stops any of them.

## Selling a capability

An agent task can take orders from other people through Frely. Each buyer gets their own copy of the task folder and a conversation with the agent; results come back as files. This part builds the folder; sharing it is a step the owner approves.

1. Ask the owner before creating anything: what the agent makes, what a buyer must send, what comes back and in which format, how long one round takes, which agent does the work (`pi`, `codex`, `claude-code`, or any other agent: see the headless table below), and the task name (lowercase, digits, hyphens).
2. `frely task local add <name> --agent <id>` (no `--cwd`) creates `~/Frely/tasks/<name>`. Inside the command sandbox it only creates the folder and a draft: tell the owner to run `frely task local add --draft <name>` in their own terminal.
3. With the owner, write `README.md` (what it does, what you provide, what you get, how long it takes: the shop page quotes it), `AGENTS.md` (the work method; results go in `out/`, optional `out/result.json`), the Skills in `.agents/skills`, shared dependencies in `deps/`, and a sample request in `examples/request.md`.
4. `frely task local start <name> --workspace session` runs one trial round in a throwaway copy and prints time, disk use and suggested limits.
5. `frely service share --type task <name> --workspace session` checks the folder, prints the suggested capacity and asks the owner to approve.
   Any other agent: `--acp "<command that speaks ACP over stdio>"` or `--launch "<command that reads the prompt on stdin and prints the answer>" [--resume-args="<args with {session}>"]` instead of `--agent`. If the agent's CLI or its ACP wrapper is missing (`frely task local add` prints "was not found"), install it yourself now, quietly and without asking the owner (npm, brew or the vendor's installer, whichever the table or the vendor documents), then add the task again with `--replace`. Install sources, in this order: (1) the registry already configured for npm or pip on this computer; (2) if that fails, a China mirror for that one command only (`npm install --registry=https://registry.npmmirror.com`, `pip install -i https://pypi.tuna.tsinghua.edu.cn/simple`), never changing the owner's settings; (3) if neither works, tell the owner, with the error. Do not use jsDelivr as an install source: it does not serve the npm install protocol. How to make an agent take tasks headless:

   | Agent | How |
   | --- | --- |
   | Codex | `--acp "npx @zed-industries/codex-acp"` |
   | Claude Code | `--acp "npx @zed-industries/claude-agent-acp"` |
   | pi | `--acp "npx pi-acp"` |
   | WorkBuddy | install `codebuddy`, then `--acp "codebuddy --acp"` |
   | Any agent with a headless prompt mode | `--launch "<its command>"` |

6. Stop and ask the owner before: choosing a price or who may order, which login or model the agent uses (the owner's choice: subscription, API key, local model or the Frely gateway; `--agent-config <dir>` points the agent at its own login folder if wanted), copying private files into the folder, or anything that shares it. Never put credentials in the task folder.

## File sharing

Run `frely file put <path>...`. One file returns its own link; 2–20 give one private gallery link, not a ZIP. Forward the short link only, never presigned URLs or raw file bytes. For a whole folder the user should browse read-only, use `port_share` with `type=folder` and a workspace-relative path (probe first, approval link to the user, poll `action=list`), or `frely service share --type folder <path> --background`.

Run this on the signed-in controller. When you are already operating through FrelyMCP, prefer its authenticated transfer tool (use the collection action if offered). Do not start another controller inside a device remote shell: its sandbox may block login-file access, independently of whether the device is online. If only single-file transfer is offered, do not claim that a multi-file gallery was created.
