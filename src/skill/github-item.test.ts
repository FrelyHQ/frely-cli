import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, stat } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installGithubItem, parseGithubRef, resolveGithubCommit, type GithubFetch } from "./github-item.js";
import { readInstall } from "./registry.js";
import { updateGithubItem } from "./item-update.js";
import { CloudItemError } from "./cloud-item.js";

const SHA = "a".repeat(40);
const base = { login: "Foo", repo: "bar.skill", commitSha: SHA, license: "MIT", hasScripts: true };

function fake(blobs: Record<string, string>, over: { mode?: Record<string, string>; type?: Record<string, string>; sizes?: Record<string, number>; truncated?: boolean } = {}) {
  const calls: string[] = [];
  const fetcher: GithubFetch = async (url) => {
    calls.push(url);
    if (url === `https://api.github.com/repos/Foo/bar.skill/git/trees/${SHA}?recursive=1`) {
      return new Response(JSON.stringify({ truncated: over.truncated ?? false, tree: Object.entries(blobs).map(([path, body]) => ({ path, type: over.type?.[path] ?? "blob", mode: over.mode?.[path] ?? "100644", size: over.sizes?.[path] ?? body.length })) }));
    }
    const raw = `https://raw.githubusercontent.com/Foo/bar.skill/${SHA}/`;
    if (url.startsWith(raw)) { const body = blobs[decodeURIComponent(url.slice(raw.length))]; return body === undefined ? new Response("", { status: 404 }) : new Response(body); }
    return new Response("", { status: 404 });
  };
  return { fetcher, calls };
}

test("installs the pinned commit without execute permission and reports it as unscanned", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-gh-")));
  const { fetcher, calls } = fake({ "SKILL.md": "---\nname: x\n---", "scripts/run.sh": "echo hi", ".github/ci.yml": "no", "link": "../x" }, { mode: { link: "120000" } });
  const result = await installGithubItem({ ...base, home, cwd: home, fetch: fetcher });
  assert.equal(result.needsReview, true);
  assert.equal(result.commit, SHA);
  assert.equal(result.files, 2);
  assert.equal((await readFile(join(result.path, "scripts/run.sh"), "utf8")), "echo hi");
  assert.equal(((await stat(join(result.path, "scripts/run.sh"))).mode & 0o111), 0);
  assert.ok(calls.every((url) => url.startsWith("https://api.github.com/") || url.startsWith("https://raw.githubusercontent.com/")));
  assert.ok(calls.filter((url) => url.startsWith("https://raw.")).every((url) => url.includes(`/${SHA}/`)));
});

test("refuses a repository without SKILL.md, a truncated or oversized listing, and an unsafe path, before downloading", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-gh-")));
  const cases: Array<ReturnType<typeof fake>> = [
    fake({ "readme.md": "x" }),
    fake({ "SKILL.md": "x" }, { truncated: true }),
    fake({ "SKILL.md": "x", "big.bin": "x" }, { sizes: { "big.bin": 300 * 1024 * 1024 } }),
    fake({ "SKILL.md": "x", "../escape": "x" }),
  ];
  for (const { fetcher, calls } of cases) {
    await assert.rejects(installGithubItem({ ...base, home, cwd: home, fetch: fetcher }), (error: unknown) => error instanceof CloudItemError);
    assert.equal(calls.some((url) => url.startsWith("https://raw.")), false);
  }
});

test("refuses a commit id or names that are not what Frely would return", async () => {
  await assert.rejects(installGithubItem({ ...base, commitSha: "main" }), CloudItemError);
  await assert.rejects(installGithubItem({ ...base, login: "../x" }), CloudItemError);
});

test("a repository GitHub no longer has gives a clear error", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-gh-")));
  await assert.rejects(installGithubItem({ ...base, home, cwd: home, fetch: async () => new Response("", { status: 404 }) }), /deleted or made private/u);
});

test("parses direct github references and rejects traversal", () => {
  assert.deepEqual(parseGithubRef("github:anthropics/skills/skills/pdf@main"), { login: "anthropics", repo: "skills", path: "skills/pdf", ref: "main" });
  assert.deepEqual(parseGithubRef("github:foo/bar"), { login: "foo", repo: "bar" });
  assert.deepEqual(parseGithubRef("https://github.com/foo/bar/tree/v1/skills/pdf"), { login: "foo", repo: "bar", path: "skills/pdf", ref: "v1" });
  assert.equal(parseGithubRef("alice/skill-name"), null);
  assert.throws(() => parseGithubRef("github:foo/bar/../escape"), CloudItemError);
  assert.throws(() => parseGithubRef("github:foo/bar@../x"), CloudItemError);
});

test("resolves a ref to a commit and installs a subdirectory, recording the source for update", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-gh-")));
  const { fetcher } = fake({ "skills/pdf/SKILL.md": "---\nname: pdf\n---", "skills/pdf/scripts/run.py": "print(1)", "other/SKILL.md": "no" });
  const commitFetch: GithubFetch = async (url, accept) => url.includes("/commits/") ? new Response(JSON.stringify({ sha: SHA })) : fetcher(url, accept);
  assert.equal(await resolveGithubCommit({ login: "Foo", repo: "bar.skill", ref: "main" }, commitFetch), SHA);
  const result = await installGithubItem({ login: "Foo", repo: "bar.skill", path: "skills/pdf", ref: "main", commitSha: SHA, license: null, home, cwd: home, fetch: fetcher });
  assert.equal(result.files, 2);
  assert.equal(result.hasScripts, true);
  assert.equal(await readFile(join(result.path, "SKILL.md"), "utf8"), "---\nname: pdf\n---");
  const record = await readInstall(result.path, home);
  assert.deepEqual(record?.source, { type: "github", login: "Foo", repo: "bar.skill", path: "skills/pdf", ref: "main", commit: SHA });
  const updated = await updateGithubItem({ folder: result.path, home, fetch: commitFetch });
  assert.equal(updated.previousCommit, SHA);
  assert.equal(updated.commit, SHA);
});

test("falls back to the codeload tarball when the API is rate-limited", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "frely-gh-")));
  const entry = (name: string, body: string) => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100); header.write("0000644\0", 100, 8); header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, 12);
    header.write("        ", 148, 8); header[156] = 48; header.write("ustar\0", 257, 6);
    let sum = 0; for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
    const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512); padded.write(body);
    return Buffer.concat([header, padded]);
  };
  const tar = gzipSync(Buffer.concat([entry("bar.skill-aaa/skills/pdf/SKILL.md", "---\nname: pdf\n---"), entry("bar.skill-aaa/other.txt", "no"), Buffer.alloc(1024)]));
  const fetcher: GithubFetch = async (url) => url.startsWith("https://codeload.github.com/") ? new Response(tar) : new Response("", { status: 403 });
  const result = await installGithubItem({ login: "Foo", repo: "bar.skill", path: "skills/pdf", commitSha: SHA, license: null, home, cwd: home, fetch: fetcher });
  assert.equal(result.files, 1);
  assert.equal(await readFile(join(result.path, "SKILL.md"), "utf8"), "---\nname: pdf\n---");
});
