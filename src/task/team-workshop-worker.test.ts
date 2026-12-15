import { strict as assert } from "node:assert";
import { test } from "node:test";
import { checkTeamWorkshopEndpoint, readWorkshopWorkerKey, teamWorkshopTick } from "./team-workshop-worker.js";
const id = "746f4ac5-7d84-4d4d-9bdb-d799c6027c08", key="a".repeat(64), lease="b".repeat(64);
const endpoint=checkTeamWorkshopEndpoint("https://frely.cloud/api/user/creator/workshops/"+id);
test("worker passes only literal text to the renderer and sends a single artifact", async()=>{
  const calls: {url:URL; init?:RequestInit}[]=[];
  const http=async (url:URL,init?:RequestInit)=>{
    calls.push(init ? {url,init} : {url});
    return Response.json(calls.length===1 ? {id,text:"../../local-file",lease} : {status:"completed"});
  };
  assert.equal(await teamWorkshopTick(endpoint,key,async text=>{assert.equal(text,"../../local-file");return Buffer.from("png");},http as typeof fetch),true);
  assert.equal(calls[1]?.url.pathname,endpoint.pathname+"/worker/"+id);
  assert.deepEqual(JSON.parse(String(calls[1]?.init?.body)),{lease,png:"cG5n"});
  assert.equal(calls[0]?.init?.redirect,"error");
});
test("worker never submits local error details and refuses public cleartext endpoints",async()=>{
  assert.throws(()=>checkTeamWorkshopEndpoint("http://example.com/api/user/creator/workshops/"+id));
  assert.throws(()=>checkTeamWorkshopEndpoint("https://frely.cloud/api/user/creator/workshops/team-1/"+id));
  let count=0;
  const http=async (_url:URL,init?:RequestInit)=>{
    if(++count===1) return Response.json({id,text:"plain",lease});
    assert.deepEqual(JSON.parse(String(init?.body)),{lease,failed:true});
    return Response.json({status:"failed"});
  };
  assert.equal(await teamWorkshopTick(endpoint,key,async()=>{throw new Error("local details");},http as typeof fetch),false);
});
test("worker key can come from FRELY_WORKSHOP_KEY for a local agent, and must be a full key",async()=>{
  assert.equal(await readWorkshopWorkerKey({FRELY_WORKSHOP_KEY:" "+key+"\n"}),key);
  await assert.rejects(readWorkshopWorkerKey({FRELY_WORKSHOP_KEY:"short"}),/FRELY_WORKSHOP_KEY/u);
});
