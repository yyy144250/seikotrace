import assert from "node:assert/strict";
import {test} from "node:test";
import {verifyOptimization} from "../dist/index.js";
import {record,rates} from "./fixtures.mjs";

const pair = async (caseId, options={}) => ({caseId,record:await record(options)});

test("pair by business case, include failed attempts, compare two optimization goals", async()=>{
  const before = [await pair("b",{input:50,status:"error"}),await pair("a",{input:100})];
  const after = [await pair("a"),await pair("b",{status:"error"})];
  const result = verifyOptimization(before,after,rates);
  assert.equal(result.verdict,"observed");
  assert.equal(result.after.perSuccessUsd,result.after.costUsd);
  assert.equal(result.change,result.deltaUsd/result.before.costUsd);
  assert.deepEqual(result.cases.map(x=>x.caseId),["a","b"]);
  assert.equal(verifyOptimization(before,after,rates,"context").verdict,"not_observed");
  after[0] = await pair("a",{text:"x"});
  assert.equal(verifyOptimization(before,after,rates,"context").verdict,"observed");
  after[0] = await pair("a",{status:"error"});
  after[1] = await pair("b");
  assert.equal(verifyOptimization(before,after,rates).verdict,"regression");
  assert.throws(()=>verifyOptimization(before,after,rates,"typo"));
  assert.throws(()=>verifyOptimization(before,before,rates));
  assert.throws(()=>verifyOptimization(before,after.slice(1),rates));
  assert.throws(()=>verifyOptimization(before,[after[0],after[0]],rates),/Duplicate/);
  const mixed = await pair("a",{app:"other"});
  assert.throws(()=>verifyOptimization(before,[mixed,after[1]],rates));
  assert.throws(()=>verifyOptimization(Array(501).fill(mixed),after),/500/);
});

test("incomplete evidence cannot masquerade as a saving",async()=>{
  const a = [await pair("a",{text:"large",input:100})];
  for (const opts of [{metered:false},{calls:0},{status:"unknown"}]) {
    const r = verifyOptimization(a,[await pair("a",opts)],rates);
    assert.equal(r.verdict,"inconclusive");
    if (!opts.status) assert.equal(r.after.costUsd,null);
  }
  const b = [await pair("a",{preparedOnly:true})];
  assert.equal(verifyOptimization(a,b,rates,"context").sentDeltaBytes,null);
  assert.equal(verifyOptimization(a,b,rates,"context").verdict,"inconclusive");
  assert.equal(verifyOptimization(a,b,rates).verdict,"observed");
  assert.equal(verifyOptimization(a,b).change,null);
  assert.equal(verifyOptimization(a,b,[{...rates[0],input:0,cached:0,output:0}]).change,null);
  b[0].record.run.spans.find(s=>s.kind==="model").usage={input:0,output:0};
  b[0].record.flow.localHits = 1;
  const local = verifyOptimization(a,b,rates);
  assert.deepEqual([local.verdict,local.after.costUsd,local.deltaUsd,local.cases[0].inputDelta],
    ["inconclusive",null,null,null]);
  const canceled = [await pair("a",{status:"canceled"})];
  assert.ok(verifyOptimization(canceled,b,rates).blockers.includes("canceled"));
});

test("reject extra case properties and preserve small paired reductions", async()=>{
  const a = await pair("a"), b = await pair("a");
  assert.throws(()=>verifyOptimization([{...a,extra:true}],[b],rates),TypeError);
  for (const {record} of [a,b]) {
    const model = record.run.spans.find(s=>s.kind==="model");
    model.usage = {input:record===a.record ? 2 : 1, output:1e9};
  }
  const result = verifyOptimization([a],[b],[{...rates[0],input:0.000001,cached:0.000001,output:1e6}]);
  assert.equal(result.verdict,"observed");
  assert.equal(result.deltaUsd,-1e-12);
  assert.equal(result.perSuccessDeltaUsd,-1e-12);
  assert.equal(result.cases[0].costDeltaUsd,-1e-12);
});
