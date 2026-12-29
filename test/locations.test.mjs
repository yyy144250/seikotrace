import assert from "node:assert/strict";
import test from "node:test";
import {locateCode} from "../dist/index.js";
import {record} from "./fixtures.mjs";

async function example(){
  const first=await record({fields:{read:["items"]},text:'{"items":[1,2,3]}'});
  const second=await record();
  const records=[first,second];
  const tool={kind:"tool",name:"read",file:"src/read.ts",line:7,symbol:"Bundle.read"};
  const map={version:1,app:"test",environment:"dev",name:"inspect",revision:"workspace",
    traceIds:records.map(r=>r.run.traceId),
    entries:[tool,{...tool,kind:"field",field:"items",line:9},{...tool,kind:"step",name:"unused"}]};
  return {records,map};
}

test("bind only the observed tool and its sampled field without echoing trace IDs",async()=>{
  const {records,map}=await example();
  const [tool,field]=map.entries;
  const result=locateCode(records,JSON.stringify(map));
  assert.deepEqual(result,{revision:"workspace",locations:[{...field,runs:1},{...tool,runs:2}],missing:[]});
  map.entries.shift();
  assert.deepEqual(locateCode(records,map).missing,[{kind:"tool",name:"read"}]);
  assert.deepEqual(locateCode([records[1]],map).locations,[]);
  const step={...records[0].run.spans[0],id:"c".repeat(16),kind:"step",name:"read"};
  delete step.outputBytes;
  delete step.repeated;
  records[0].run.spans.push(step);
  assert.deepEqual(locateCode(records,map).missing,[{kind:"step",name:"read"},{kind:"tool",name:"read"}]);
});

test("reject mismatched versions of a run set, scope and replayed request IDs",async()=>{
  const {records,map}=await example();
  for (const patch of [{environment:"staging"},{app:"other"},{name:"new"},{traceIds:map.traceIds.slice(1)}])
    assert.throws(()=>locateCode(records,{...map,...patch}));
  assert.throws(()=>locateCode([records[0],records[0]],map));
  assert.throws(()=>locateCode([],map));
  for (const r of records) r.run.spans.find(s=>s.kind==="model").requestId="12345678-1234-1234-1234-123456789abc";
  assert.throws(()=>locateCode(records,map));
});
