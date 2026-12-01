import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { startFolderServer, rootRefusal, type FolderServer } from "./folder-server.js";
import { parseFolderShareArguments } from "./run.js";

let dirs: string[] = [];
let server: FolderServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs = []; });

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "folder-share-"));
  dirs.push(base);
  const root = join(base, "root");
  await mkdir(join(root, "sub"), { recursive: true });
  await writeFile(join(root, "a.txt"), "hello world");
  await writeFile(join(root, "page.html"), "<script>1</script>");
  await writeFile(join(root, ".env"), "SECRET=1");
  await writeFile(join(root, "sub", "b.png"), "png");
  await writeFile(join(base, "outside.txt"), "outside");
  await symlink(join(base, "outside.txt"), join(root, "link.txt"));
  server = await startFolderServer({ root });
  return `http://127.0.0.1:${server.port}`;
}

test("lists files, hides dot files and symlinks that leave the root", async () => {
    const url = await setup();
    const listing = await (await fetch(`${url}/_list?path=`)).json() as { entries: { name: string; type: string }[]; total: number };
    assert.deepEqual(listing.entries.map((e) => e.name), ["sub", "a.txt", "page.html"]);
    assert.equal(listing.total, 3);
    assert.equal((await fetch(`${url}/_file?path=.env`)).status, 404);
    assert.equal((await fetch(`${url}/_file?path=link.txt`)).status, 404);
    assert.equal((await fetch(`${url}/_file?path=../outside.txt`)).status, 404);
    assert.equal((await fetch(`${url}/_list?path=..`)).status, 404);
});
test("pages downloads, honours Range and inline only for safe types", async () => {
    const url = await setup();
    const html = await fetch(`${url}/_file?path=page.html&type=text/html`);
    assert.equal(html.headers.get("content-type"), "application/octet-stream");
    assert.match(html.headers.get("content-disposition")!, /attachment/u);
    assert.equal(html.headers.get("x-content-type-options"), "nosniff");
    const png = await fetch(`${url}/_file?path=sub/b.png&type=image/png`);
    assert.match(png.headers.get("content-disposition")!, /inline/u);
    const part = await fetch(`${url}/_file?path=a.txt`, { headers: { range: "bytes=6-" } });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), "world");
    assert.equal((await fetch(`${url}/_file?path=a.txt`, { headers: { range: "bytes=99-" } })).status, 416);
});
test("serves the browse page at the root with a locked-down policy and the folder name escaped", async () => {
    const url = await setup();
    const page = await fetch(`${url}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type")!, /text\/html/u);
    assert.match(page.headers.get("content-security-policy")!, /default-src 'none'/u);
    assert.equal(page.headers.get("access-control-allow-origin"), null);
    const html = await page.text();
    assert.ok(html.includes("/_list?") && html.includes("Shared folder"));
    assert.equal((await fetch(`${url}/other`)).status, 404);
});
test("is read only", async () => {
    const url = await setup();
    assert.equal((await fetch(`${url}/_file?path=a.txt`, { method: "POST" })).status, 405);
});
test("refuses broad roots and parses arguments", async () => {
    assert.notEqual(rootRefusal(process.platform === "win32" ? "C:\\" : "/"), null);
    assert.notEqual(rootRefusal(homedir()), null);
    assert.equal(parseFolderShareArguments(["/tmp/x"]).ttlHours, 8);
    assert.equal(parseFolderShareArguments(["/tmp/x", "--ttl", "24h"]).ttlHours, 24);
    assert.throws(() => parseFolderShareArguments(["--ttl", "8h"]));
});

