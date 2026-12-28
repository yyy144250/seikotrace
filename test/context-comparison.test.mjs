import assert from "node:assert/strict";
import {test} from "node:test";
import {compareContext} from "../dist/index.js";
import {record,rates} from "./fixtures.mjs";

async function pair(options,caseId="sample") {
  return {caseId,record:await record(options)};
}

test("measure paired repeat traffic and all-attempt cost using independent evidence",async()=>{
  const before = [await pair({text:"x".repeat(80),input:100}),await pair({input:50,status:"error"},"other")];
  const after = [await pair({status:"error"},"other"),await pair({text:"x".repeat(20),tool:"summary"})];
  const result = compareContext(before,after,rates);
  assert.equal(result.verdict,"observed");
  assert.equal(result.reviewDeltaBytes,-60);
  assert.equal(result.sentDeltaBytes,-120);
  assert.equal(result.business.after.ok,1);
  assert.equal(result.business.after.perSuccessUsd,result.business.after.costUsd);
  assert.deepEqual(result.tools.map(t=>[t.name,t.reviewDeltaBytes]),[["read",-80],["summary",20]]);
  assert.equal(compareContext(before,after).verdict,"inconclusive");
  assert.throws(()=>compareContext(before,after.slice(1),rates),/matching/);
  assert.throws(()=>compareContext(before,before,rates),/Duplicate/);
});

test("a cheaper run cannot hide a lost outcome, incomplete observation or unreported usage",async()=>{
  const before = [await pair({input:100,text:"larger"})];
  for(const opts of [{preparedOnly:true},{unknown:true},{error:true}]) {
    const c = compareContext(before,[await pair(opts)],rates);
    assert.equal(c.verdict,"inconclusive");
    assert.equal(c.reviewDeltaBytes,null);
    assert.equal(c.sentDeltaBytes,null);
    assert.deepEqual(c.tools,[]);
  }
  assert.equal(compareContext(before,[await pair({metered:false})],rates).verdict,"inconclusive");
  const bad = compareContext(before,[await pair({status:"error"})],rates);
  assert.equal(bad.verdict,"regression");
  assert.deepEqual(bad.business.quality.regressed,["sample"]);
  assert.equal(compareContext(before,[await pair({input:300})],rates).verdict,"not_observed");
  assert.equal(compareContext(before,[await pair({text:"larger"})],rates).verdict,"not_observed");
});
