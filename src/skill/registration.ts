import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CloudToolError } from "./cloud-item.js";

type Call = (name: string, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface Pending { challengeId: string; email: string }
export interface PendingStore { read(): Promise<Pending | null>; write(value: Pending): Promise<void>; clear(): Promise<void> }

function pendingPath(): string {
  return join(process.env.XDG_RUNTIME_DIR || join(homedir(), ".cache"), "frely", "pending-registration.json");
}

/** Keeps the challenge between the two runs of `frely item install ... --email` then `... --code`; separate from the sign-in challenge so neither disturbs the other. */
export const fileStore: PendingStore = {
  async read() {
    try {
      const value = JSON.parse(await readFile(pendingPath(), "utf8")) as Partial<Pending>;
      return typeof value.challengeId === "string" && typeof value.email === "string" ? { challengeId: value.challengeId, email: value.email } : null;
    } catch { return null; }
  },
  async write(value) {
    const path = pendingPath();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  },
  async clear() { await unlink(pendingPath()).catch(() => undefined); },
};

export type RegistrationStep =
  | { state: "code_sent"; emailMasked: string; expiresIn: number; reference?: string }
  | { state: "registered"; email: string };

/**
 * Registers an email for the signed-in account when it holds a gift but has no verified email (a gift claimed without signing up). Two runs:
 * with an address it mails a six-digit code; with the code it verifies it, and the account becomes an ordinary registered one that keeps its gift.
 */
export async function registerEmail(input: { email?: string | undefined; code?: string | undefined }, call: Call, store: PendingStore = fileStore): Promise<RegistrationStep> {
  if (input.code !== undefined) {
    if (!/^\d{6}$/u.test(input.code)) throw new Error("--code takes the six-digit code from the email.");
    const pending = await store.read();
    if (!pending) throw new Error("No registration code was requested from this computer. Run the command with --email <address> first.");
    const done = await call("account.register_email", { challengeId: pending.challengeId, code: input.code });
    await store.clear();
    return { state: "registered", email: typeof done.email === "string" ? done.email : pending.email };
  }
  if (input.email === undefined) throw new Error("Registering needs --email <address>.");
  const sent = await call("account.register_email", { email: input.email });
  if (typeof sent.challengeId !== "string") throw new CloudToolError("invalid_operation_output");
  await store.write({ challengeId: sent.challengeId, email: input.email });
  return {
    state: "code_sent", emailMasked: typeof sent.emailMasked === "string" ? sent.emailMasked : input.email,
    expiresIn: typeof sent.expiresIn === "number" ? sent.expiresIn : 600,
    ...(typeof sent.reference === "string" ? { reference: sent.reference } : {}),
  };
}
