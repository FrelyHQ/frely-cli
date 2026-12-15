import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const tokenPattern = /^[a-f0-9]{64}$/u;
const uuid = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const idPattern = new RegExp("^"+uuid+"$", "u");
// A workshop belongs to its user, so its endpoint names only the workshop (no Team segment).
const endpointPattern = new RegExp("^/api/user/creator/workshops/"+uuid+"$", "u");
const maxImage = 512*1024;

export function checkTeamWorkshopEndpoint(input:string): URL {
  const url = new URL(input);
  const local = url.protocol === "http:" && url.hostname === "127.0.0.1";
  if ((!local && url.protocol !== "https:") || url.search || url.hash || url.username || url.password || !endpointPattern.test(url.pathname)) {
    throw new Error("Enter the exact HTTPS Workshop endpoint.");
  }
  return url;
}

export async function teamWorkshopTick(endpoint:URL, token:string, render:(value:string)=>Promise<Buffer>, fetcher:typeof fetch=fetch) {
  if (!tokenPattern.test(token)) throw new Error("Invalid Workshop worker key.");
  const request = async (suffix:string, data?:unknown) => {
    const url = new URL(endpoint.pathname+"/worker"+suffix, endpoint.origin);
    return fetcher(url, { method:"POST", redirect:"error", signal:AbortSignal.timeout(8000),
      headers:{ "x-frely-workshop-worker":token, ...(data===undefined ? {} : {"content-type":"application/json"}) },
      ...(data===undefined ? {} : {body:JSON.stringify(data)}) });
  };
  const claimed = await request("");
  if (claimed.status === 401 || claimed.status === 403 || claimed.status === 404) throw new WorkshopKeyRejected("Worker key rejected. Check the endpoint, or generate a new key.");
  if (!claimed.ok) throw new Error("Workshop could not deliver an order.");
  const bytes = await boundedText(claimed,12_000);
  const order = JSON.parse(bytes) as { id?:unknown; text?:unknown; lease?:unknown } | null;
  if (order === null) return false;
  if (typeof order.id !== "string" || !idPattern.test(order.id) || typeof order.lease !== "string" || !tokenPattern.test(order.lease) ||
      typeof order.text !== "string" || !order.text.trim() || Buffer.byteLength(order.text) > 2048) throw new Error("Invalid Workshop order.");
  let png:Buffer | undefined;
  try { png = await render(order.text); } catch { /* Send the fixed failure state, never local diagnostics or text. */ }
  const delivered = png !== undefined && png.length <= maxImage;
  const result = delivered && png ? {png:png.toString("base64")} : {failed:true};
  const finished = await request("/"+order.id, {lease:order.lease,...result});
  if (!finished.ok) throw new Error("Workshop did not accept the delivery.");
  return delivered;
}

async function boundedText(response:Response, limit:number) {
  const stream = response.body?.getReader();
  if (!stream) throw new Error("Invalid Workshop response.");
  const chunks: Uint8Array[] = [];
  let bytes=0;
  try {
    while (true) {
      const next=await stream.read();
      if (next.done) break;
      bytes+=next.value.length;
      if (bytes>limit) throw new Error("Invalid Workshop response.");
      chunks.push(next.value);
    }
  } finally { await stream.cancel().catch(()=>undefined); }
  return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
}

class WorkshopKeyRejected extends Error {}

export async function runTeamWorkshopWorker(endpoint:URL, key:string, output:(text:string)=>void, signal:AbortSignal) {
  if (!tokenPattern.test(key)) throw new Error("Invalid Workshop worker key.");
  if (process.platform !== "darwin") throw new Error("The Text to PNG Workshop worker currently needs macOS.");
  const root=await mkdtemp(join(tmpdir(),"frely-team-workshop-"));
  try {
    const source=join(root,"render.swift"), binary=join(root,"render");
    await writeFile(source,rendererSource,{flag:"wx",mode:0o600});
    try {
      await exec("/usr/bin/swiftc", ["-module-cache-path",join(root,"swift-cache"),source,"-o",binary], {timeout:90_000});
    } catch { throw new Error("Workshop renderer unavailable. Install the macOS Command Line Tools and retry."); }
    const render = async (text:string) => {
      const folder=await mkdtemp(join(root,"order-"));
      try {
        const input=join(folder,"input.txt"), result=join(folder,"result.png");
        await writeFile(input,text,{flag:"wx",mode:0o600});
        // The binary and both paths are owned by this process; the only remote input is the UTF-8 file contents.
        await exec(binary,[input,result],{timeout:12_000});
        return await readFile(result);
      } finally { await rm(folder,{recursive:true,force:true}); }
    };
    output("Workshop worker started. Orders are received automatically. Press Ctrl+C to stop.\n");
    while (!signal.aborted) {
      try {
        if (await teamWorkshopTick(endpoint,key,render)) output("Delivered a Workshop order.\n");
      } catch (error) {
        if (error instanceof WorkshopKeyRejected) throw error;
        output("Workshop temporarily unavailable; retrying.\n");
      }
      await sleep(4_000,undefined,{signal}).catch(() => undefined);
    }
  } finally { await rm(root,{recursive:true,force:true}); }
}

/**
 * The worker key comes from FRELY_WORKSHOP_KEY when set (a local AI agent started from the web page's prompt runs the
 * command without a terminal), otherwise from a hidden paste in the owner terminal. Either way it is kept in process memory.
 */
export async function readWorkshopWorkerKey(env:NodeJS.ProcessEnv = process.env):Promise<string> {
  const fromEnv = env.FRELY_WORKSHOP_KEY?.trim();
  if (fromEnv) {
    if (!tokenPattern.test(fromEnv)) throw new Error("Invalid Workshop worker key in FRELY_WORKSHOP_KEY.");
    return fromEnv;
  }
  const stdin = process.stdin;
  if (!stdin.isTTY || !process.stderr.isTTY) throw new Error("Paste the Workshop worker key in an interactive terminal, or set FRELY_WORKSHOP_KEY.");
  process.stderr.write("Workshop worker key (hidden): ");
  return new Promise((resolve,reject)=>{
    let value="";
    const finish=(error?:Error)=>{
      stdin.off("data",onData); stdin.setRawMode(false); stdin.pause();
      process.stderr.write("\n");
      if(error) reject(error); else resolve(value.trim());
    };
    const onData=(data:Buffer)=>{
      for(const char of data.toString("utf8")) {
        if(char==="\u0003") return finish(new Error("Canceled."));
        if(char==="\r" || char==="\n") return finish();
        if(char==="\u007f" || char==="\b") value=value.slice(0,-1);
        else if(/[a-f0-9]/u.test(char) && value.length<64) value+=char;
      }
    };
    stdin.setRawMode(true); stdin.on("data",onData); stdin.resume();
  });
}

const rendererSource = `import AppKit
import CoreText
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 3 else { exit(2) }
let input = URL(fileURLWithPath: CommandLine.arguments[1])
let output = URL(fileURLWithPath: CommandLine.arguments[2])
let data = try Data(contentsOf: input)
guard data.count <= 2048, let text = String(data: data, encoding: .utf8), !text.isEmpty else { exit(3) }
let width = 960, pad = 52
let font = CTFontCreateWithName("PingFangSC-Regular" as CFString, 32, nil)
let ink = CGColor(red: 0.13, green: 0.22, blue: 0.17, alpha: 1)
let para = NSMutableParagraphStyle()
para.lineBreakMode = .byCharWrapping
para.lineSpacing = 9
let rich = NSAttributedString(string: text, attributes: [
    NSAttributedString.Key(kCTFontAttributeName as String): font,
    NSAttributedString.Key(kCTForegroundColorAttributeName as String): ink,
    .paragraphStyle: para
])
let setter = CTFramesetterCreateWithAttributedString(rich)
let rectSize = CTFramesetterSuggestFrameSizeWithConstraints(setter, CFRange(), nil, CGSize(width: width - 2*pad, height: 2600), nil)
guard rectSize.height < 2400 else { exit(4) }
let height = max(270, Int(ceil(rectSize.height)) + 2*pad + 18)
guard let ctx = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width*4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { exit(5) }
ctx.setFillColor(CGColor(red: 0.97, green: 0.98, blue: 0.95, alpha: 1))
ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
ctx.setFillColor(CGColor(red: 0.21, green: 0.37, blue: 0.28, alpha: 1))
ctx.fill(CGRect(x: 0, y: height-9, width: width, height: 9))
ctx.textMatrix = .identity
let body = CGPath(rect: CGRect(x: pad, y: pad, width: width - 2*pad, height: height - 2*pad - 18), transform: nil)
let frame = CTFramesetterCreateFrame(setter, CFRange(), body, nil)
guard CTFrameGetVisibleStringRange(frame).length == rich.length else { exit(6) }
CTFrameDraw(frame, ctx)
guard let image = ctx.makeImage(), let dest = CGImageDestinationCreateWithURL(output as CFURL, UTType.png.identifier as CFString, 1, nil) else { exit(7) }
CGImageDestinationAddImage(dest, image, nil)
guard CGImageDestinationFinalize(dest) else { exit(8) }
`;
