import test from "node:test";
import assert from "node:assert/strict";
import { summarize } from "../dist/index.js";

const run = {version:1,app:"review",environment:"dev",traceId:"1".repeat(32),name:"run",
  status:"ok",durationMs:1,startedAt:1710000000000,spans:[{kind:"model",name:"api",provider:"local",
    model:"mini",status:"ok",usage:{input:100,output:0,cached:80},id:"a".repeat(16),startMs:0,durationMs:1}]};
const price = [{provider:"local",model:"mini",input:2,cached:1,output:4}];
test("cohort does not silently merge applications or bill replays",()=>{
  const failure={...run,traceId:"2".repeat(32),status:"error"};
  assert.equal(summarize([run,failure],price).perSuccessUsd,0.00024);
  assert.throws(()=>summarize([run,run],price), /Duplicate run/);
  assert.throws(()=>summarize([run,{...failure,environment:"prod"}],price), /separate reports/);
  const spans=[{...run.spans[0],requestId:"11111111-2222-3333-4444-555555555555"}];
  assert.throws(()=>summarize([{...run,spans},{...failure,spans}],price), /Duplicate model/);
});
