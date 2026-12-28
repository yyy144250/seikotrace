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
  assert.match(t.recommendation,/按需补查/);
  assert.equal(analyzeContext([records.at(-1)]).tools[0].profile.peakBytes,null);
});

test("one giant response or many copies in one HTTP request need different actions",async()=>{
  const small = await record({at:86400000});
  const giant = await record({text:"x".repeat(1000),at:86400000-1});
  const batch = analyzeContext([small,giant]);
  assert.equal(batch.tools[0].profile.pattern,"concentrated");
  assert.match(batch.tools[0].recommendation,/单次/);
  assert.deepEqual(batch.days.map(d=>[d.dayStart,d.reviewBytes]),[[0,1000],[86400000,3]]);
  const [duplicates] = analyzeContext([await record({calls:1,copies:4})]).tools;
  assert.equal(duplicates.reviewDuplicateBytes,9);
  assert.match(duplicates.recommendation,/拼进/);
});
