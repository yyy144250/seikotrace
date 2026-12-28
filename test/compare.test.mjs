import assert from "node:assert/strict";
import test from "node:test";
import { compareRuns } from "../dist/compare.js";

const rates = ["mini","large"].map(model => ({provider:"demo",model,input:2,cached:1,output:4}));
function sample(caseId,trace,input,status="ok",model="mini") {
  return {caseId,run:{version:1,app:"shop",environment:"dev",traceId:trace.repeat(32),
    name:"review",startedAt:1700000000000,durationMs:10,status,spans:[
      {kind:"model",name:"ask",provider:"demo",model,id:"a".repeat(16),status:"ok",startMs:0,durationMs:1,
        usage:{input:input*1e6,cached:0,output:0}}
    ]}};
}
function retry(entry,model="mini") {
  entry.run.spans.push({...entry.run.spans[0],id:"b".repeat(16),status:"error",model});
}

test("pair by case, charge failed and canceled attempts, and explain changes by stage",()=>{
  const before=[sample("a","1",3),sample("b","2",1,"error"),sample("c","3",1,"canceled")];
  const after=[sample("c","4",1,"error"),sample("b","5",1),sample("a","6",2)];
  retry(before[0]);
  after[2].run.spans[0].parentId="f".repeat(16);
  after[2].run.spans.push({kind:"step",name:"ask",id:"f".repeat(16),status:"ok",startMs:0,durationMs:2});
  const report=compareRuns(before,after,rates);
  assert.deepEqual(report.quality,{improved:["b"],regressed:[],unknown:[]});
  assert.deepEqual([report.before.costUsd,report.after.costUsd,report.costDeltaUsd],[16,8,-8]);
  assert.deepEqual([report.before.perSuccessUsd,report.after.perSuccessUsd,report.perSuccessDeltaUsd],[16,4,-12]);
  assert.deepEqual(report.models,[{provider:"demo",model:"mini",costDeltaUsd:-8}]);
  assert.deepEqual(report.stages,[{kind:"model",name:"ask",costDeltaUsd:-12},
    {kind:"step",name:"ask",costDeltaUsd:4}]);
  assert.equal(report.savings,"observed");
  assert.deepEqual(report.cases[0],{caseId:"a",before:"ok",after:"ok",inputDelta:-4000000,costDeltaUsd:-8});
  assert.deepEqual(report.blockers,[]);
  assert.doesNotMatch(JSON.stringify(report),/traceId|requestId|startedAt|spans/);
});

test("equal aggregate outcomes can hide regressions despite lower spend",()=>{
  const report=compareRuns([sample("a","1",2),sample("b","2",2,"error")],
    [sample("b","3",1),sample("a","4",1,"canceled")],rates);
  assert.deepEqual(report.quality,{regressed:["a"],improved:["b"],unknown:[]});
  assert.equal(report.costDeltaUsd,-4);
  assert.equal(report.savings,"inconclusive");
  assert.deepEqual(report.blockers,["regression"]);
});

test("business outcomes must be known and include a success on both sides",()=>{
  for (const status of ["unknown","error","canceled"]) {
    const report=compareRuns([sample("a","1",2,status)],[sample("a","2",1)],rates);
    assert.equal(report.perSuccessDeltaUsd,null);
    assert.equal(report.savings,"inconclusive");
    assert.ok(report.blockers.includes("no_success"));
    if (status==="unknown") {
      assert.deepEqual(report.quality,{regressed:[],improved:[],unknown:["a"]});
      assert.ok(report.blockers.includes("unknown_outcome"));
    }
  }
});

test("model switches, relative call shares and pairwise swaps block attribution",()=>{
  const before=[sample("a","1",4),sample("b","2",4,"ok","large")];
  const swapped=[sample("a","3",1,"ok","large"),sample("b","4",1)];
  const weighted=[sample("a","5",1),sample("b","6",1,"ok","large")];
  retry(weighted[0]);
  for (const after of [swapped,weighted]) {
    const report=compareRuns(before,after,rates);
    assert.deepEqual(report.blockers,["model_mix_changed"]);
    assert.equal(report.savings,"inconclusive");
  }
  const moved=compareRuns([before[0]],[swapped[0]],rates);
  assert.deepEqual(moved.models,[{provider:"demo",model:"mini",costDeltaUsd:-8},
    {provider:"demo",model:"large",costDeltaUsd:2}]);
});

test("never compare a priced subtotal to a full bill or hide a missing case measurement",()=>{
  const before=[sample("a","1",3),sample("b","2",3)];
  for (const change of [
    r=>delete r.spans[0].usage.cached, r=>delete r.spans[0].usage,
    r=>r.spans[0].model="unpriced",r=>r.dropped=1,r=>r.spans=[]
  ]) {
    const after=[sample("a","3",1),sample("b","4",1)];
    change(after[0].run);
    const report=compareRuns(before,after,rates);
    assert.ok(report.blockers.includes("incomplete_cost"));
    assert.equal(report.savings,"inconclusive");
    assert.equal(report.costDeltaUsd,null);
    assert.equal(report.perSuccessDeltaUsd,null);
    assert.ok([...report.models,...report.stages].every(row=>row.costDeltaUsd===null));
  }
});

test("reprice both groups with one table, respect explicit zero, require lower total too",()=>{
  const before=[sample("a","1",2),sample("b","2",1,"error")];
  const after=[sample("a","3",2),sample("b","4",2)];
  const report=compareRuns(before,after,rates);
  assert.equal(report.perSuccessDeltaUsd,-2);
  assert.equal(report.costDeltaUsd,2);
  assert.equal(report.savings,"not_observed");
  const free=compareRuns(before,after,[{...rates[0],input:0,cached:0,output:0}]);
  assert.equal(free.costDeltaUsd,0);
  assert.equal(free.savings,"not_observed");
  assert.throws(()=>compareRuns(before,after,[...rates,rates[0]]),/Duplicate/);
});

test("reject mismatched cases, unsafe labels, extra bodies, mixed tasks and cross-group replays",()=>{
  const a=sample("a","1",1), b=sample("a","2",1), c=sample("b","3",1);
  assert.throws(()=>compareRuns([],[],rates),/non-empty/);
  assert.throws(()=>compareRuns([a],[c],rates),/matching/);
  assert.throws(()=>compareRuns([a],[b,c],rates),/matching/);
  assert.throws(()=>compareRuns([a,a],[b],rates),/Duplicate caseId/);
  assert.throws(()=>compareRuns([a],[a],rates),/Duplicate run/);
  for (const caseId of ["sk-secret","mail@example.com","free text","/path",null,1]) {
    assert.throws(()=>compareRuns([{...a,caseId}],[b],rates),/Invalid comparison/);
  }
  assert.throws(()=>compareRuns([{...a,prompt:"private"}],[b],rates),/Invalid comparison/);
  for (const field of ["app","environment","name","prompt"]) {
    const changed=structuredClone(b);
    changed.run[field]="other";
    assert.throws(()=>compareRuns([a],[changed],rates),TypeError);
  }
  for (const entry of [a,b]) entry.run.spans[0].requestId="11111111-2222-3333-4444-555555555555";
  assert.throws(()=>compareRuns([a],[b],rates),/Duplicate model request/);
});
