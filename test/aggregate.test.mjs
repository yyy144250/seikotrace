import test from "node:test";
import assert from "node:assert/strict";
import {analyzeContext, createContextAnalyzer} from "../dist/index.js";
import {record} from "./fixtures.mjs";

test("separate sent bytes, repeated copies, cross-request carry and data quality",async()=>{
  const records = await Promise.all([
    record({copies:2,text:"文"}),record({status:"error"}),record({preparedOnly:true}),
    record({unknown:true}),record({error:true})
  ]);
  const r = analyzeContext(records);
  assert.deepEqual([r.runs,r.completeRuns,r.partialRuns,r.unobservedRuns,r.error],[5,2,2,1,1]);
  const [tool] = r.tools;
  assert.deepEqual([tool.calls,tool.outputs,tool.sentBytes,tool.preparedBytes],[5,5,30,30]);
  assert.deepEqual([tool.firstSeenBytes,tool.carriedBytes,tool.duplicateBytes],[12,12,6]);
  assert.deepEqual([tool.reviewBytes,r.reviewBytes,tool.affectedRuns,r.unknownMessages],[12,12,2,2]);
});

test("filter one operation by start time, exclude end boundary and reject mixed scopes or replays",async()=>{
  const old = await record({at:9}), a = await record(), b = await record({at:11});
  const other = await record({environment:"stage"}), newer = await record({at:12});
  assert.throws(()=>analyzeContext([old,other]),/Filter/);
  assert.throws(()=>analyzeContext([old,{...old,run:{...old.run,name:"other"}}]),/Filter/);
  assert.throws(()=>analyzeContext([old,old]),/Duplicate/);
  assert.throws(()=>analyzeContext([],{from:5,until:5}),/filter/);
  const r = analyzeContext([b,old,a,newer,other],{environment:"dev",from:10,until:12});
  assert.deepEqual([r.runs,r.firstStartedAt,r.lastStartedAt],[2,10,11]);
  assert.equal(analyzeContext([a],{app:"missing"}).scope,null);
});

test("accumulator disallows replayed model requests and returns detached results",async()=>{
  const [a,b] = await Promise.all([record(),record()]);
  for(const r of [a,b]) r.run.spans[1].requestId="11111111-1111-1111-1111-111111111111";
  const collector=createContextAnalyzer();
  collector.add(a);
  const snapshot=collector.summary();
  snapshot.tools[0].name="anything";
  assert.throws(()=>collector.add(b),/Duplicate/);
  assert.equal(collector.summary().tools[0].name,"read");
  assert.equal(collector.summary().runs,1);
});
