import {test} from "node:test";
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {parseContextRecord} from "../dist/index.js";

const load = name => JSON.parse(readFileSync(new URL("../contracts/"+name,import.meta.url),"utf8"));
test("the shared v1 fixture and invalid mutations match the Python SDK contract",()=>{
  const record = load("context-v1.json");
  assert.deepEqual(parseContextRecord(record), record);
  for (const [path,value] of load("invalid-v1.json")) {
    const copy = structuredClone(record);
    const node = path.slice(0,-1).reduce((item,key)=>item[key],copy);
    node[path.at(-1)] = value;
    assert.throws(()=>parseContextRecord(copy),TypeError,path.join("."));
  }
});
