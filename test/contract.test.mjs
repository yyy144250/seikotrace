import test from "node:test";
import assert from "node:assert/strict";
import { parseRun } from "../dist/index.js";

const run = {version:1,app:"audit",environment:"dev",traceId:"f".repeat(32),
  name:"review",startedAt:1700000000000,durationMs:20,status:"error",
  spans:[
    {id:"a".repeat(16),parentId:"b".repeat(16),kind:"model",name:"chat",provider:"demo",model:"a/b",status:"ok",startMs:1,durationMs:9,usage:{input:10,output:0,cached:0}},
    {id:"b".repeat(16),kind:"step",name:"plan",status:"ok",startMs:0,durationMs:12},
    {id:"c".repeat(16),kind:"tool",name:"read",status:"error",startMs:12,durationMs:8,repeated:true,outputBytes:0}
  ]};
test("business outcome and model status are independent, order need not be topological", () => {
  const record = parseRun(run);
  assert.deepEqual(record,run);
  record.spans[0].usage.cached=4;
  assert.equal(run.spans[0].usage.cached,0);
});
test("rejects missing evidence, cycles, unexpected bodies and invalid time ranges", () => {
  for (const change of [
    r=>r.version=2,r=>r.app="team_sk-private",r=>r.spans[1].parentId=r.spans[0].id,
    r=>r.spans[0].parentId="e".repeat(16),r=>r.spans.push(r.spans[0]),
    r=>r.spans[0].usage.input=null,r=>delete r.spans[0].usage.output,r=>r.spans[0].usage.cached=11,
    r=>r.spans[0].usage.body="private",r=>r.spans[2].requestId="bad",
    r=>r.spans[2].durationMs=9,r=>r.spans[1].outputBytes=1,r=>r.status="done",r=>r.payload="secret"
  ]) {
    const value=structuredClone(run);
    change(value);
    assert.throws(()=>parseRun(value),/Invalid SeikoTrace run/);
  }
});
