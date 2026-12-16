import { strict as assert } from "node:assert";
import { test } from "node:test";
import { requestOwnerHttpPreview } from "./owner-http-preview-request.js";

const deviceId="drd_"+"a".repeat(32),origin="https://frely.cloud",url=origin+"/device?preview="+"r".repeat(32);

test("requests exact owner port and returns only the opaque same-origin browser approval, in one call",async()=>{
  let calls=0,closed=0;
  const data=await requestOwnerHttpPreview({port:42001,ttlSeconds:180},{
    target:async()=>({deviceId,origin}),
    controller:async()=>({close:async()=>{closed++;},call:async(name,args)=>{
      calls++;assert.equal(name,"request_port_preview");
      assert.deepEqual(args,{deviceId,port:42001,ttlSeconds:180});
      return {structuredContent:{state:"approval_required",approvalUrl:url,frpc:"untrusted",grant:"untrusted"}};
    }}),
  });
  assert.deepEqual(data,{state:"approval_required",approvalUrl:url});
  assert.equal(calls,1);
  assert.equal(closed,1);
});

test("refuses ready, foreign-origin and capability failure without falling back to shares.create or sending approval codes",async()=>{
  for(const result of [
    {structuredContent:{state:"ready",approvalUrl:url}},
    {structuredContent:{state:"approval_required",approvalUrl:"https://other.test/device?preview="+"r".repeat(32)}},
    {structuredContent:{state:"approval_required",approvalUrl:url+"&token=unexpected"}},
    {isError:true},
  ]) {
    let calls=0;
    await assert.rejects(requestOwnerHttpPreview({port:42001},{
      target:async()=>({deviceId,origin}),
      controller:async()=>({close:async()=>undefined,call:async name=>{calls++;assert.equal(name,"request_port_preview");return result;}}),
    }));
    assert.equal(calls,1);
  }
  let opened=false;
  await assert.rejects(requestOwnerHttpPreview({port:65536},{target:async()=>{opened=true;return {deviceId,origin};}}));
  assert.equal(opened,false);
});
