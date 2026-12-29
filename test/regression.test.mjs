import assert from "node:assert/strict";
import test from "node:test";
import {checkRegression,verifyOptimization} from "../dist/index.js";
import {record,rates} from "./fixtures.mjs";

const policy={version:1,minPairs:1,maxCostBps:500};
const price=[{...rates[0],input:1,cached:1,output:0}];
const pair=async (input,caseId="sample",opts={})=>({caseId,record:await record({input,calls:1,...opts})});
const check=async (a,b,opts={})=>checkRegression([await pair(a)],[await pair(b)],price,{...policy,...opts});

test("basis points include equality, zero baseline and steady cost without requiring savings",async()=>{
  assert.equal((await check(100,105)).status,"pass");
  const report=await check(100,106,{maxInputBps:500,maxCaseCostBps:500});
  assert.equal(report.status,"fail");
  assert.deepEqual(report.violations.map(x=>x.rule),["total_cost","success_cost","input","case_cost"]);
  assert.equal((await check(0,1)).status,"fail");
  const same=await check(0,0);
  assert.equal(same.status,"pass");
  assert.equal(same.verification.verdict,"not_observed");
});

test("exact prices catch a one-trillionth increase hidden by display rounding",async()=>{
  const table=[{...price[0],input:1000000,output:0.000001}];
  const a=await pair(1e9), b=await pair(1e9);
  b.record.run.spans.at(-1).usage.output=2;
  const r=checkRegression([a],[b],table,{...policy,maxCostBps:0});
  assert.equal(r.verification.before.costUsd,r.verification.after.costUsd);
  assert.equal(r.status,"fail");
  assert.equal(r.verification.deltaUsd,1e-12);
  assert.doesNotThrow(()=>JSON.stringify(r));
});

test("masking a regression with a cheaper second case still fails its own cap",async()=>{
  const a=[await pair(10,"a"),await pair(90,"b")], b=[await pair(10,"b"),await pair(30,"a")];
  const r=checkRegression(a,b,price,JSON.stringify({...policy,maxCaseCostBps:500,caseIds:["b","a"]}));
  assert.deepEqual(r.verification,verifyOptimization(a,b,price));
  assert.deepEqual(r.violations,[{rule:"case_cost",caseId:"a"}]);
  assert.equal(r.status,"fail");
  assert.deepEqual((await check(10,8,{minPairs:2,caseIds:["other","sample"]})).blockers,["min_pairs","case_set"]);
});

test("known business loss wins even if rates or cases are missing, unknown never passes",async()=>{
  for (const status of ["error","canceled","unknown","ok"]) {
    const r=checkRegression([await pair(100)],[await pair(1,"sample",{status})],[],{...policy,minPairs:2});
    assert.equal(r.status,status==="ok" || status==="unknown"?"inconclusive":"fail");
    if(r.status==="fail") assert.deepEqual(r.violations,[{rule:"business",caseId:"sample"}]);
    assert.ok(r.blockers.includes("incomplete_cost"));
  }
});

test("optional context rule requires observed transport and catches extra copies",async()=>{
  const a=await pair(1), b=await pair(1,"sample",{copies:2});
  const p={...policy,maxReviewBps:0};
  assert.deepEqual(checkRegression([a],[b],price,p).violations,[{rule:"review"}]);
  const c=await pair(1,"sample",{preparedOnly:true});
  assert.equal(checkRegression([a],[c],price,p).status,"inconclusive");
});

test("reject malformed policies, duplicate keys, supplied reports and identifier-shaped case labels",async()=>{
  const a=await pair(1),b=await pair(2);
  for (const patch of [{maxCostBps:1.2},{maxReviewBps:null},{maxInputBps:true},{maxCostBps:-1},
    {caseIds:["id","id"]},{caseIds:["a".repeat(32)]},{version:2},{status:"pass"},{minPairs:0}])
    assert.throws(()=>checkRegression([a],[b],price,{...policy,...patch}));
  assert.throws(()=>checkRegression([a],[b],price,'{"maxCostBps":900,'+JSON.stringify(policy).slice(1)));
  assert.throws(()=>checkRegression([{...a,caseId:a.record.run.traceId}],[b],price,policy));
  assert.throws(()=>checkRegression([a],[b],[{...price[0],token:"private"}],policy));
});

test("do not read live flow twice when deciding whether a response was reused",async()=>{
  const a=await pair(100), b=await pair(1,"sample",{preparedOnly:true});
  b.record.run.spans.at(-1).usage={input:0,output:0};
  const flow=b.record.flow;
  let reads=0;
  b.record={...b.record,get flow(){return ++reads===1?{...flow,localHits:1}:flow}};
  const r=checkRegression([a],[b],price,policy);
  assert.equal(reads,1);
  assert.equal(r.status,"inconclusive");
  assert.ok(r.blockers.includes("local_cache"));
});
