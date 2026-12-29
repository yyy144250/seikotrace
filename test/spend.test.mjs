import {test} from "node:test";
import assert from "node:assert/strict";
import {analyzeSpend} from "../dist/index.js";

const scope = {app:"shop", environment:"test", name:"help"};
const query = {from:0, until:40, step:10};
function row(from, runs, costUsd, rest={}) {
  return {from, until:from+10, runs, ok:runs, error:0, canceled:0, unknown:0,
    modelCalls:runs, metered:runs, priced:runs, dropped:0, cacheReports:0,
    input:runs*5, output:runs, cached:0, costUsd, ...rest};
}
const check = (...buckets) => analyzeSpend({scope,buckets},query);

test("decomposes spend using all business runs including errors",()=>{
  const x = check(row(0,10,10),row(20,20,24,{error:10,ok:10}));
  assert.equal(x.status,"increase");
  assert.equal(x.driver,"volume");
  assert.equal(x.deltaUsd,14);
  assert.equal(x.volumeUsd,10);
  assert.equal(x.unitUsd,4);
  assert.equal(x.after.perRunUsd,1.2);
  assert.equal(x.evidenceFrom,20);
  const down = check(row(10,10,10),row(20,10,8));
  assert.equal(down.status,"decrease");
  assert.equal(down.driver,"unit");
  assert.equal(check(row(10,10,10),row(20,10,11)).status,"stable");
});

test("cost estimates never extrapolate from missing metering, pricing or dropped steps",()=>{
  for (const [reason,fields] of [
    ["metering",{metered:8,priced:6}],["pricing",{priced:0,costUsd:null}],["dropped",{dropped:1}]
  ]) {
    const x = check(row(10,10,10,fields),row(20,10,20));
    assert.equal(x.reason,reason);
    assert.equal(x.evidenceFrom,10);
    assert.equal(x.before.perRunUsd,null);
    assert.equal(x.deltaUsd,null);
    assert.equal(x.driver,null);
  }
  assert.equal(check(row(10,9,0),row(20,10,2)).reason,"sample");
  const zero = check(row(0,10,0),row(30,10,1));
  assert.equal(zero.status,"increase");
  assert.equal(zero.change,null);
  assert.equal(check(row(0,10,0),row(20,10,0)).status,"stable");
  assert.equal(check(row(0,10,null,{modelCalls:0,priced:0,metered:0,input:0,output:0}),
    row(20,10,1)).reason,"calls");
});

test("computes equal time exposure even with gaps, partial edges and odd grids",()=>{
  const x=analyzeSpend({scope,buckets:[{...row(5,50,999),until:10},row(10,10,999),
    row(20,10,1),row(50,20,2),{...row(60,10,999),until:65}]},{from:5,until:65,step:10});
  assert.deepEqual([x.before.from,x.before.until,x.after.from,x.after.until],[20,40,40,60]);
  assert.equal(x.unitUsd,0);
  assert.equal(x.volumeUsd,1);
  assert.equal(analyzeSpend({scope,buckets:[]},{from:1,until:21,step:10}).reason,"window");
  assert.throws(()=>check(row(0,1,2),row(0,1,2)));
  assert.throws(()=>check(row(0,10,1,{input:Number.MAX_SAFE_INTEGER}),row(10,10,1)),RangeError);
});

test("investigation leads are normalized and require observable evidence",()=>{
  const a = row(0,10,1,{cached:30,cacheReports:10});
  for (const [signal,extra] of [
    ["calls",{modelCalls:24,metered:24,priced:24}],["input",{input:120}],["output",{output:24}],
    ["cache",{cached:50,cacheReports:20}],[null,{cached:0,cacheReports:19}]
  ]) {
    const b = row(20,20,3,extra);
    assert.equal(check(a,b).signal,signal);
    assert.equal(check(a,{...b,costUsd:2}).signal,null);
  }
  assert.equal(check(a,row(20,10,1),row(30,10,3)).evidenceFrom,30);
});
