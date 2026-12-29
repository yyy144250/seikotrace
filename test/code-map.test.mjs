import assert from "node:assert/strict";
import test from "node:test";
import {parseCodeMap} from "../dist/index.js";

const point={kind:"tool",name:"read",file:"src/read.ts",line:7,symbol:"Bundle.read"};
const map={version:1,app:"test",environment:"dev",name:"inspect",revision:"workspace",
  traceIds:["1".repeat(32)],entries:[point]};

test("accept versioned sidecar without retaining application objects",()=>{
  const input={...map,revision:"b".repeat(40),entries:[point,{...point,kind:"field",field:"modules"}]};
  assert.deepEqual(parseCodeMap(JSON.stringify(input)),input);
  assert.notEqual(parseCodeMap(input).entries[0],point);
  for (const change of [{version:2},{traceIds:["0".repeat(32)]},{traceIds:[...map.traceIds,...map.traceIds]},
    {revision:"main"},{entries:[point,point]},{entries:[]},{body:"private"}])
    assert.throws(()=>parseCodeMap({...map,...change}));
  assert.throws(()=>parseCodeMap(JSON.stringify(map).replace("{",'{ "version":1,')));
});

test("reject private paths, malformed bindings, accessors and unsafe display values",()=>{
  for(const file of ["/home/me/x.ts","a/../b.py","../a.go","C:\\x.ts","file://a.ts","~/.env","a/./x.js",
    "file.ts:7","a//b.ts","sk-secret.ts","x.html","a/\nb.js","a./b.ts","foo..bar.js",".env.js","a".repeat(64)+".ts"])
    assert.throws(()=>parseCodeMap({...map,entries:[{...point,file}]}));
  for (const change of [{kind:"field"},{field:"modules"},{symbol:"f()"}, {line:0},{line:1.5},{source:"body"}])
    assert.throws(()=>parseCodeMap({...map,entries:[{...point,...change}]}));
  let read=false;
  assert.throws(()=>parseCodeMap({...map,get entries(){read=true;return []}}));
  assert.equal(read,false);
});
