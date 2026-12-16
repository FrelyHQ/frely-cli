import { openController,resultData,type Controller } from "../controller/client.js";
import { readConfig } from "../auth.js";
import { storedDevice } from "../device/control.js";

type Target={port:number;ttlSeconds?:number};
export async function requestOwnerHttpPreview(opts:Target,deps:{
  target?:()=>Promise<{deviceId:string;origin:string}>;
  controller?:()=>Promise<Pick<Controller,"call"|"close">>;
}={}) {
  if(!Number.isInteger(opts.port)||opts.port<1||opts.port>65535||
     (opts.ttlSeconds!==undefined&&(!Number.isInteger(opts.ttlSeconds)||opts.ttlSeconds<60||opts.ttlSeconds>86400)))
    throw new Error("Specify a localhost port and a duration of 60 seconds to 24 hours.");
  const target=await (deps.target??async function(){
    const device=await storedDevice();
    if(!device)throw new Error("This computer must already be enrolled and linked to use browser port approval.");
    return {deviceId:device.deviceId,origin:new URL((await readConfig()).relayUrl).origin};
  })();
  const client=await (deps.controller??openController)();
  try{
    const result=await client.call("request_port_preview",{deviceId:target.deviceId,port:opts.port,
      ...(opts.ttlSeconds!==undefined?{ttlSeconds:opts.ttlSeconds}:{})});
    const data=resultData(result);
    if(result.isError||data?.state!=="approval_required"||typeof data.approvalUrl!=="string")throw new Error("Private preview is unavailable on this instance or device.");
    const url=new URL(data.approvalUrl);
    if(url.protocol!=="https:"||url.origin!==target.origin||url.pathname!=="/device"||url.hash||url.username||url.password||
       [...url.searchParams.keys()].length!==1||!/^[A-Za-z0-9_-]{32}$/u.test(url.searchParams.get("preview")??""))
      throw new Error("Frely did not return a valid approval page.");
    // Deliberately not the legacy shares.create flow: no fallback, codes, waiting, grants, or ready-link polling.
    return { state:"approval_required" as const,approvalUrl:url.toString() };
  }finally{await client.close().catch(()=>undefined);}
}
