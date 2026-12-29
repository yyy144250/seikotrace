import assert from "node:assert/strict";
import test from "node:test";
import {diagnoseCost} from "../dist/diagnosis.js";
import {record,rates} from "./fixtures.mjs";

async function cohort(options={}, count=10) {
  return Promise.all(Array.from({length:count},()=>record(options)));
}
const micros = usd=>Math.round(usd*1e6);
const call = r=>r.run.spans.find(s=>s.kind==="model");

test("independent cohorts reconcile volume, cost per run and each attribution dimension",async()=>{
  const before = await cohort({calls:1}), after = await cohort({calls:1,input:20},15);
  for (const row of after) {
    const model = call(row);
    model.usage = {input:20,cached:4,output:2,reasoning:1};
    model.parentId = row.run.spans[0].id;
  }
  const d = diagnoseCost(before,after,rates);
  assert.deepEqual(d.issues,[]);
  assert.deepEqual([d.deltaUsd,d.volumeUsd,d.unitUsd,d.perRunDeltaUsd].map(micros),[420,120,300,20]);
  assert.deepEqual(d.tokens.map(t=>[t.kind,micros(t.deltaUsd)]),[["uncached",12],["cached",4],["output",4]]);
  assert.deepEqual(d.stages.map(t=>[t.kind,t.name,micros(t.deltaUsd)]),[["tool","read",44],["model","model",-24]]);
  for (const group of [d.models,d.stages,d.tokens])
    assert.ok(Math.abs(group.reduce((sum,r)=>sum+r.deltaUsd,0)-d.perRunDeltaUsd)<1e-15);
  assert.deepEqual(d,diagnoseCost(before.reverse(),after.reverse(),rates));
});

test("reject mixed operations, replay across windows, malformed flows and invalid prices",async()=>{
  const [a,b] = await cohort({},2);
  assert.throws(()=>diagnoseCost([a],[a],rates),/Duplicate/);
  assert.throws(()=>diagnoseCost([a],[b],rates.concat(rates)),/Duplicate/);
  b.run.name = "other";
  assert.throws(()=>diagnoseCost([a],[b],rates),/operation/);
  b.run.name = a.run.name;
  call(a).requestId = call(b).requestId = "12345678-1234-1234-1234-123456789abc";
  assert.throws(()=>diagnoseCost([a],[b],rates),/Duplicate/);
  b.flow.sources[0].sentBytes++;
  assert.throws(()=>diagnoseCost([a],[b],rates),/Invalid/);
});

test("do not attribute incomplete, unpriced, locally cached or undersampled cohorts",async()=>{
  const a = await cohort(), b = await cohort();
  for (const [issue,edit] of [
    ["sample",rows=>rows.pop()],
    ["calls",rows=>{ rows[0].run.spans=[]; rows[0].flow={version:1,dropped:0,sources:[],events:[]}; }],
    ["dropped",rows=>rows[0].run.dropped=1],
    ["metering",rows=>delete call(rows[0]).usage],
    ["pricing",rows=>call(rows[0]).model="unknown"],
    ["missing_cache",rows=>delete call(rows[0]).usage.cached],
    ["local_cache",rows=>{
      call(rows[0]).usage={input:0,cached:0,output:0};
      rows[0].flow={version:1,dropped:0,sources:[],events:[],localHits:1};
    }],
  ]) {
    const rows = structuredClone(b);
    edit(rows);
    const d = diagnoseCost(a,rows,rates);
    assert.ok(d.issues.includes(issue));
    assert.ok(d.before.perRunUsd>0 && d.after.costUsd>0);
    if (issue!=="sample") assert.equal(d.after.perRunUsd,null);
    assert.deepEqual([d.deltaUsd,d.volumeUsd,d.unitUsd,d.perRunDeltaUsd],[null,null,null,null]);
    assert.deepEqual([d.models,d.stages,d.tokens],[[],[],[]]);
  }
  assert.deepEqual(diagnoseCost([],[]).issues,["sample","calls"]);
});

test("flat pricing allows total input only; failures and model mix changes stay visible",async()=>{
  const a = await cohort(), b = await cohort();
  const model = call(b[0]);
  model.provider = "other";
  delete model.usage.cached;
  model.status = "error";
  b[0].run.status = "unknown";
  const d = diagnoseCost(a,b,[...rates,{...rates[0],provider:"other",cached:2}]);
  assert.equal(d.deltaUsd,0);
  assert.deepEqual(d.issues,["outcome","model_error","model_mix","cache_unknown","context"]);
  assert.deepEqual(d.tokens.map(t=>t.kind),["input","output"]);
  assert.deepEqual(d.models.map(t=>t.provider),["demo","other"]);
});

test("a trillionth of a dollar survives large common charges and changing run counts",async()=>{
  const a = await cohort({input:1e9,calls:1}), b = await cohort({input:1e9,calls:1},20);
  call(b[0]).usage.output++;
  const d = diagnoseCost(a,b,[{...rates[0],input:1e6,output:1e-6}]);
  assert.equal(d.deltaUsd,d.volumeUsd); // indistinguishable at this scale
  assert.equal(d.unitUsd,1e-12);
  assert.ok(Math.abs(d.perRunDeltaUsd-5e-14)<1e-29);
  assert.equal(d.models[0].deltaUsd,d.perRunDeltaUsd);
  assert.equal(d.stages[0].deltaUsd,d.perRunDeltaUsd);
});
