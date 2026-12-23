import assert from "node:assert/strict";
import test from "node:test";
import { NamespaceNotFoundError, parseInstallSource, resolveInstallNamespace, type NamespaceDeps } from "./namespace.js";
import { ItemNotFoundError, type ResolvedItem } from "./resolve.js";

const SHA = "a".repeat(40);
const frelyItem = (bound?: boolean): ResolvedItem => ({ kind: "skill", id: "skill_" + "b".repeat(24), name: "alice/tool", version: 1, ...(bound === undefined ? {} : { ownerGithubBound: bound }) });

function deps(over: Partial<NamespaceDeps>): NamespaceDeps {
  return {
    resolveFrely: async () => { throw new ItemNotFoundError("alice/tool", false); },
    probeUser: async () => null,
    probeRepo: async () => null,
    ...over,
  };
}

test("a full URL names its source, with or without https://", () => {
  assert.deepEqual(parseInstallSource("https://github.com/alice/tool"), { source: "github", ref: { login: "alice", repo: "tool" } });
  assert.deepEqual(parseInstallSource("github.com/alice/tool"), { source: "github", ref: { login: "alice", repo: "tool" } });
  assert.deepEqual(parseInstallSource("www.github.com/alice/tool/tree/main/skills/x"), { source: "github", ref: { login: "alice", repo: "tool", path: "skills/x", ref: "main" } });
  assert.deepEqual(parseInstallSource("https://frely.cloud/@alice/tool"), { source: "frely", name: "alice/tool" });
  assert.deepEqual(parseInstallSource("frely.cloud/@alice/tool"), { source: "frely", name: "alice/tool" });
  assert.deepEqual(parseInstallSource("frely.cloud/@alice/tool/install.md"), { source: "frely", name: "alice/tool" });
  assert.deepEqual(parseInstallSource("alice/tool"), { source: "plain", owner: "alice", name: "tool" });
  assert.deepEqual(parseInstallSource("alice/tool@3"), { source: "plain", owner: "alice", name: "tool", version: 3 });
  assert.equal(parseInstallSource("skill_" + "b".repeat(24)), null);
});

test("Frely only: installs Frely, no warning", async () => {
  const decision = await resolveInstallNamespace("alice", "tool", undefined, deps({ resolveFrely: async () => frelyItem() }));
  assert.equal(decision.source, "frely");
  if (decision.source === "frely") { assert.equal(decision.warning, undefined); assert.equal(decision.note, undefined); }
});

test("GitHub only: Frely misses, GitHub installs", async () => {
  const decision = await resolveInstallNamespace("alice", "tool", undefined, deps({ probeRepo: async () => SHA }));
  assert.equal(decision.source, "github");
  if (decision.source === "github") assert.equal(decision.commitSha, SHA);
});

test("both exist and the Frely owner bound the same-name GitHub account: Frely wins, note only", async () => {
  const seen: Array<string | undefined> = [];
  const decision = await resolveInstallNamespace("alice", "tool", undefined, deps({
    probeUser: async () => ({ id: "7", login: "alice" }),
    probeRepo: async () => SHA,
    resolveFrely: async (_name, githubOwnerId) => { seen.push(githubOwnerId); return frelyItem(true); },
  }));
  assert.deepEqual(seen, ["7"]);
  assert.equal(decision.source, "frely");
  if (decision.source === "frely") { assert.equal(decision.warning, undefined); assert.match(decision.note ?? "", /github:alice\/tool/u); }
});

test("same-name GitHub user, Frely owner not bound: explicit same-name warning", async () => {
  const decision = await resolveInstallNamespace("alice", "tool", undefined, deps({
    probeUser: async () => ({ id: "7", login: "alice" }),
    probeRepo: async () => SHA,
    resolveFrely: async () => frelyItem(false),
  }));
  assert.equal(decision.source, "frely");
  if (decision.source === "frely") assert.match(decision.warning ?? "", /存在同名用户，请注意甄别，当前使用的是 Frely 用户的/u);
});

test("same-name GitHub user without the repository still warns; an older server without the bound flag warns too", async () => {
  const decision = await resolveInstallNamespace("alice", "tool", undefined, deps({
    probeUser: async () => ({ id: "7", login: "alice" }),
    resolveFrely: async () => frelyItem(),
  }));
  assert.equal(decision.source, "frely");
  if (decision.source === "frely") assert.match(decision.warning ?? "", /存在同名用户/u);
});

test("neither namespace: the error says both were checked", async () => {
  await assert.rejects(resolveInstallNamespace("alice", "tool", undefined, deps({})),
    (error: unknown) => error instanceof NamespaceNotFoundError && /checked both/u.test((error as Error).message));
});

test("a Frely failure that is not not-found never falls back to GitHub", async () => {
  await assert.rejects(resolveInstallNamespace("alice", "tool", undefined, deps({
    resolveFrely: async () => { throw new Error("network down"); },
    probeRepo: async () => SHA,
  })), /network down/u);
});
