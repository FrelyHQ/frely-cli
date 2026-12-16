import { createHash, createHmac, createPublicKey, verify, type KeyObject } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceIdentity } from "../device/identity.js";
import { frpcConfigToml, parseShareGrant, type ShareGrant } from "./frpc-config.js";
import { ensureFrpc } from "./frpc.js";
import { startGateway } from "./gateway.js";
import { probeLoopback, spawnFrpcProcess, waitForTunnel } from "./run.js";

export const OWNER_HTTP_PREVIEW_CAPABILITY = "http-preview:owner-browser:v1";
export const OWNER_HTTP_PREVIEW_PROBE_PATH = "/.well-known/frely-owner-http-preview";
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
const NONCE = /^[A-Za-z0-9_-]{43}$/u;
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/u;

type Staged = {
  ownerId: string; deviceId: string; epoch: string; port: number; nonce: string;
  ttlSeconds: number; issuedAtMs: number; stageExpiresAtMs: number;
};
type Binding = {
  ownerId: string; id: string; deviceId: string; epoch: string; grantId: string; port: number; intentNonce: string;
};
type LaunchDeps = { probe: typeof probeLoopback; ensureFrpc: typeof ensureFrpc; gateway: typeof startGateway;
  spawn: typeof spawnFrpcProcess; now: () => number };
const invalid = () => new Error("Private preview request was refused.");
function asRecord(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid();
  return data as Record<string, unknown>;
}
function exact(data: Record<string, unknown>, names: readonly string[]) {
  if (Object.keys(data).length !== names.length || names.some(name => !Object.hasOwn(data,name))) throw invalid();
}
function normalizedKey(value: string, pattern: RegExp): Buffer {
  if (!pattern.test(value)) throw invalid();
  const key = Buffer.from(value,"base64url");
  if (key.toString("base64url") !== value) throw invalid();
  return key;
}
function digest(data: Uint8Array | string) { return createHash("sha256").update(data).digest("hex"); }
export function ownerPreviewAttachBytes(binding: Binding, grant: ShareGrant, key: Uint8Array, expiresAtMs: number): Buffer {
  return Buffer.from(JSON.stringify(["frely.owner-http-preview.attach.v1",
    binding.ownerId,binding.id,binding.deviceId,binding.epoch,binding.grantId,binding.port,binding.intentNonce,
    expiresAtMs,grant.url,grant.expiresAt,grant.node,grant.frpc.serverAddr,grant.frpc.serverPort,grant.frpc.user,
    grant.frpc.proxyName,grant.frpc.subdomain,digest(grant.frpc.token),digest(key)]));
}
function verifySigner(key: KeyObject, bytes: Buffer, signature: string) {
  if (!verify(null,bytes,key,normalizedKey(signature,SIGNATURE))) throw invalid();
}
function readiness(binding: Binding, markerKey: Uint8Array, probe: LaunchDeps["probe"]) {
  return async (nonce: string): Promise<string | null> => {
    if (!NONCE.test(nonce) || !await probe(binding.port)) return null;
    return createHmac("sha256",markerKey).update(JSON.stringify(["frely.owner-http-preview.probe.v1",nonce,
      binding.ownerId,binding.id,binding.deviceId,binding.epoch,binding.grantId,binding.port])).digest("base64url");
  };
}

export function ownerPreviewSigner(env: NodeJS.ProcessEnv = process.env): KeyObject | null {
  if (env.FRELY_OWNER_HTTP_PREVIEW !== "1") return null;
  try {
    const key = createPublicKey({ format:"der",type:"spki",key:normalizedKey(env.FRELY_OWNER_HTTP_PREVIEW_SIGNER_SPKI ?? "", /^[A-Za-z0-9_-]{50,100}$/u) });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch { return null; }
}

/** One per authenticated WebSocket. Pending intents and active tunnels are deliberately never carried over to another connection. */
export function createOwnerPreviewDaemon(options: {
  ownerId: string; deviceId: string; identity: DeviceIdentity; launchSigner: KeyObject; signal: AbortSignal;
  trustedShareDomain?: string; deps?: Partial<LaunchDeps>;
}) {
  const deps: LaunchDeps = { probe:probeLoopback, ensureFrpc, gateway:startGateway, spawn:spawnFrpcProcess, now:Date.now, ...options.deps };
  const stages = new Map<string,Staged>();
  const active = new Map<string,()=>void>();
  let launches = 0;
  let epoch: string | undefined;
  const domain = options.trustedShareDomain ?? "share.frely.cloud";
  options.signal.addEventListener("abort",()=>{stages.clear(); for (const stop of active.values()) stop();},{once:true});
  async function prepare(data: Record<string, unknown>) {
    exact(data,["action","ownerId","deviceId","epoch","port","nonce","ttlSeconds","stageExpiresAtMs"]);
    const {ownerId,deviceId,epoch:requestEpoch,port,nonce,ttlSeconds,stageExpiresAtMs}=data;
    if (ownerId!==options.ownerId || deviceId!==options.deviceId || typeof requestEpoch!=="string" || !ID.test(requestEpoch) ||
        (epoch!==undefined && epoch!==requestEpoch) || typeof port!=="number" || !Number.isInteger(port) || port<1 || port>65535 ||
        typeof nonce!=="string" || !NONCE.test(nonce) || typeof ttlSeconds!=="number" || !Number.isInteger(ttlSeconds) || ttlSeconds<60 || ttlSeconds>86400 ||
        typeof stageExpiresAtMs!=="number" || !Number.isSafeInteger(stageExpiresAtMs) || stageExpiresAtMs<=deps.now() ||
        stageExpiresAtMs>deps.now()+120_000) throw invalid();
    for (const [key,s] of stages) if (s.stageExpiresAtMs<=deps.now()) stages.delete(key);
    if (stages.size>=8 || stages.has(nonce)) throw invalid();
    epoch=requestEpoch;
    const staged: Staged={ownerId,deviceId,epoch:requestEpoch,port,nonce,ttlSeconds,stageExpiresAtMs,issuedAtMs:deps.now()};
    stages.set(nonce,staged);
    if (!await deps.probe(port) || options.signal.aborted || deps.now()>=stageExpiresAtMs) { stages.delete(nonce); throw invalid(); }
    const target = `http://localhost:${port}`;
    const intent={capability:OWNER_HTTP_PREVIEW_CAPABILITY,ownerId,deviceId,epoch:requestEpoch,target,audience:"self",ttlSeconds,nonce,issuedAtMs:staged.issuedAtMs};
    const signature=options.identity.signMessage(JSON.stringify([OWNER_HTTP_PREVIEW_CAPABILITY,ownerId,deviceId,requestEpoch,target,"self",ttlSeconds,nonce,staged.issuedAtMs]));
    return { intent,signature };
  }
  async function start(data: Record<string, unknown>) {
    exact(data,["action","id","nonce","epoch","port","grant","markerKey","expiresAtMs","signature"]);
    const {id,nonce,epoch:requestEpoch,port,markerKey,expiresAtMs,signature}=data;
    if (typeof id!=="string" || !/^[A-Za-z0-9_-]{32}$/u.test(id) || typeof nonce!=="string" || typeof markerKey!=="string" ||
        typeof signature!=="string" || typeof expiresAtMs!=="number" || !Number.isSafeInteger(expiresAtMs)) throw invalid();
    const staged=stages.get(nonce);
    if (!staged || staged.stageExpiresAtMs<=deps.now() || staged.epoch!==requestEpoch || staged.port!==port ||
        expiresAtMs<=deps.now() || expiresAtMs>deps.now()+staged.ttlSeconds*1000 || launches>=4 || active.has(id)) throw invalid();
    const grant=parseShareGrant(data.grant);
    if (grant.folder || grant.share?.visibility!=="self" || grant.url!==`https://${grant.frpc.subdomain}.${domain}/` ||
        Date.parse(grant.expiresAt)!==expiresAtMs) throw invalid();
    const marker=normalizedKey(markerKey,NONCE);
    const binding={ownerId:staged.ownerId,id,deviceId:staged.deviceId,epoch:staged.epoch,grantId:grant.id,port:staged.port,intentNonce:nonce};
    verifySigner(options.launchSigner,ownerPreviewAttachBytes(binding,grant,marker,expiresAtMs),signature);
    stages.delete(nonce);
    launches++;
    let directory: string | undefined;
    let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
    let frpc: ReturnType<typeof spawnFrpcProcess> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      if (!active.delete(id)) return;
      launches--;
      if (expiry) clearTimeout(expiry);
      frpc?.kill();
      void gateway?.close().catch(()=>undefined);
      if (directory) void rm(directory,{recursive:true,force:true}).catch(()=>undefined);
      marker.fill(0);
    };
    active.set(id,stop);
    const assertActive = () => { if (!active.has(id) || options.signal.aborted || deps.now()>=expiresAtMs) throw invalid(); };
    try {
      // No process starts until the daemon consumed the signed, exact single-use stage.
      if (!await deps.probe(staged.port)) throw invalid();
      assertActive();
      const binary=await deps.ensureFrpc(); assertActive();
      gateway=await deps.gateway({host:new URL(grant.url).hostname,targetPort:staged.port,rewriteHost:true,
        ownerPreviewMarker:readiness(binding,marker,deps.probe)});
      if (!active.has(id)) { await gateway.close(); throw invalid(); }
      directory=await mkdtemp(join(tmpdir(),"frely-owner-preview-"));
      if (!active.has(id)) { await rm(directory,{recursive:true,force:true}); throw invalid(); }
      await chmod(directory,0o700);
      const config=join(directory,"frpc.toml");
      await writeFile(config,frpcConfigToml(grant,gateway.port),{mode:0o600}); assertActive();
      frpc=deps.spawn(binary,config);
      void frpc.done.then(stop,stop);
      expiry=setTimeout(stop,Math.max(1,expiresAtMs-deps.now())); expiry.unref?.();
      const ready=await waitForTunnel(frpc,Math.min(20_000,Math.max(1,expiresAtMs-deps.now())));
      if (!ready.ok) throw invalid(); assertActive();
      await rm(config,{force:true}); assertActive();
      return binding;
    } catch { stop(); throw invalid(); }
  }
  return { async handle(payload: unknown) {
    if (options.signal.aborted) throw invalid();
    const data=asRecord(payload);
    if (data.action==="prepare") return prepare(data);
    if (data.action==="start") return start(data);
    throw invalid();
  } };
}
