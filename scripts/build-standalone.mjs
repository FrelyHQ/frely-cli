import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const RUNTIME_ABI = Number(/export const RUNTIME_ABI = (\d+);/u.exec(await readFile("src/runtime-info.ts", "utf8"))?.[1]);
if (!Number.isInteger(RUNTIME_ABI)) throw new Error("RUNTIME_ABI not found in src/runtime-info.ts");
const targets = new Set(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "linux-x64-musl", "linux-arm64-musl", "windows-x64", "windows-arm64"]);
const target = process.argv[2] ?? `${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
if (!targets.has(target)) throw new Error(`Unsupported standalone target: ${target}`);
const metadata = JSON.parse(await readFile("package.json", "utf8"));
const filename = `frely-${target}${target.startsWith("windows") ? ".exe" : ""}`;
const output = join("artifacts", filename);
await mkdir("artifacts", { recursive: true });
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", shell: process.platform === "win32" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`${command} failed: ${code}`)));
  });
}
{
  await new Promise((resolve, reject) => {
    const child = spawn("bun", ["build", "src/launcher.ts", "--compile", `--target=bun-${target}`, "--minify",
      "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig", "--no-compile-autoload-tsconfig", "--no-compile-autoload-package-json",
      "--define", `FRELY_BUILD_VERSION=${JSON.stringify(metadata.version)}`, "--define", "FRELY_STANDALONE=true", "--define", `FRELY_BUILD_TARGET=${JSON.stringify(target)}`,
      "--outfile", output], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Standalone compilation failed: ${code}`)));
  });
  // （环境：darwin 宿主机, 原因：bun 1.4.0 编译产物的内嵌 adhoc 签名无效，Apple Silicon 内核直接 SIGKILL；
  //   本机重签后才能运行，校验和必须在其之后计算。ubuntu 交叉编译的 darwin 产物同样带无效签名（v0.23.23 起 macOS 上 Killed: 9），所以 darwin 目标必须在 macOS 上构建。）
  if (target.startsWith("darwin") && process.platform === "darwin") {
    await run("codesign", ["--force", "--sign", "-", output]);
  } else if (target.startsWith("darwin") && process.env.GITHUB_ACTIONS) {
    throw new Error("darwin standalone targets must be built on macOS so they can be re-signed.");
  }
}
// The same application as a standalone bundle: an update downloads this instead of the whole executable when the launcher is compatible.
// It is identical for every target (the launcher supplies the target at run time), so it is written once; later targets reuse the file.
{
  const bundle = join("artifacts", "frely-app.js");
  await new Promise((resolve, reject) => {
    const child = spawn("bun", ["build", "src/index.ts", "--target=bun", "--minify", "--define", `FRELY_BUILD_VERSION=${JSON.stringify(metadata.version)}`, "--define", "FRELY_STANDALONE=true", "--outfile", bundle], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`Application bundle failed: ${code}`)));
  });
  const bundleHash = createHash("sha256").update(await readFile(bundle)).digest("hex");
  await writeFile(`${bundle}.sha256`, `${bundleHash}  frely-app.js\n`);
  await writeFile(join("artifacts", "app-manifest.json"), `${JSON.stringify({ version: metadata.version, minRuntimeAbi: RUNTIME_ABI, sha256: bundleHash })}\n`);
}
const hash = createHash("sha256").update(await readFile(output)).digest("hex");
await writeFile(`${output}.sha256`, `${hash}  ${filename}\n`);
console.log(`Standalone artifact: ${output}`);
