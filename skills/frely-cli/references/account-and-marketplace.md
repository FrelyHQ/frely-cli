# Account and Marketplace

Read when signing in/registering, calling account APIs (API keys, Credit, plans, orders, Creator items), or installing/calling marketplace Skills, Prompts, MCPs, or Agents.

## Sign in

Run `frely doctor --json` to see whether the CLI is signed in. If not, run `frely login` and show the pairing page and code. The user enters the code in their own signed-in Frely browser while the CLI waits. Run `frely login --wait` to resume before expiry if interrupted. Email sign-in remains available via explicit `--email` and `--code` options. A prefilled pairing code (`--pairing-code`) registers one pending request with its issuer; it does not log in or turn on remote control. The owner still approves in Frely. Never interpret a prefill code as approval.

## Account APIs

- Read and call account operations (API keys, Credit, plans, orders, Creator items) with `frely api list`, `frely api describe <tool>`, `frely api call <tool> --json '{...}'`.
- The first call needs a browser authorization the user completes; if it fails because there is no terminal, tell the user to run the command once themselves.

## Marketplace installs

- Install a marketplace Skill or Prompt: `frely item install <username/skill-name> --host <your host>`; add `--scope project --dir <project>` to install it for one project instead of globally.
- The same command installs a published Agent (`frely item install <username/name> --host <your host>`); then use `frely item call`. When an Agent needs the user's project files, add `--read` (optionally `--read <dir>`): the Agent can then read files of that directory through read-only tools that run on this computer, only the files it asks for; `.git`, `.env*`, key files and git-ignored files are never sent, and the result lists the files read. Tell the user before you add it.
- Use a marketplace MCP without configuring it in your client: `frely item install <username/mcp-name>` installs a Skill that calls it through `frely item tools|call <username/mcp-name>`. Each call is billed or needs a pass as in any MCP client. `frely item config <username/mcp-name>` prints the `mcpServers` JSON for clients that should connect to that one MCP directly.
