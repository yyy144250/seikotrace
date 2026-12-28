import {test} from "node:test";
import assert from "node:assert/strict";
import {analyzeContext} from "../dist/index.js";
import {record} from "./fixtures.mjs";

test("HTTP 200 with model processing failure is not a verified repetition",async()=>{
  const r = await record();
  r.run.spans[1].status = "error";
  assert.equal(analyzeContext([r]).reviewBytes,0);
  for (const f of [null,[],false,42]) assert.throws(()=>analyzeContext([r],f),/filter/);
});

test("per-tool quantiles include clean zeros and ignore unsupported observations",async()=>{
  const records=await Promise.all([record(),record(),record(),record({calls:1}),record({preparedOnly:true})]);
  const [t] = analyzeContext(records).tools;
  assert.deepEqual(t.profile,{pattern:"recurring",eligibleRuns:4,p50Bytes:3,p95Bytes:3,peakBytes:3});
  assert.equal(t.affectedRuns,3);
  assert.equal(t.priority,"watch");
  const big = await Promise.all(Array.from({length:3},()=>record({text:"x".repeat(5000)})));
  assert.match(analyzeContext(big).tools[0].recommendation,/按需补查/);
  assert.equal(analyzeContext([records.at(-1)]).tools[0].profile.peakBytes,null);
});

test("one giant response or many copies in one HTTP request need different actions",async()=>{
  const small = await record({at:86400000});
  const giant = await record({text:"x".repeat(10000),at:86400000-1});
  const batch = analyzeContext([small,giant]);
  assert.equal(batch.tools[0].profile.pattern,"concentrated");
  assert.match(batch.tools[0].recommendation,/单次/);
  assert.deepEqual(batch.days.map(d=>[d.dayStart,d.reviewBytes]),[[0,10000],[86400000,3]]);
  const [duplicates] = analyzeContext([await record({calls:1,copies:4,text:"x".repeat(2048)})]).tools;
  assert.equal(duplicates.reviewDuplicateBytes,6144);
  assert.match(duplicates.recommendation,/拼进/);
});

test("a tiny recurring budget is observable but does not warrant the same action as a large bundle",async()=>{
  const records = await Promise.all(Array.from({length:6},()=>record({text:"x".repeat(20)})));
  const [budget] = analyzeContext(records).tools;
  assert.equal(budget.profile.pattern,"recurring");
  assert.equal(budget.reviewBytes,120);
  assert.equal(budget.priority,"watch");
  assert.doesNotMatch(budget.recommendation,/按需补查|先传结论/);
  const [large] = analyzeContext([...records,await record({text:"x".repeat(5000)})]).tools;
  assert.equal(large.priority,"review");
  assert.match(large.recommendation,/单次/);
});
