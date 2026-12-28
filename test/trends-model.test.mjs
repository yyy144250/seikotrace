import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {rollup, bucketSnapshot, smallerRanges} from "../dist/web/rollup.js";
import {snapshot} from "../dist/web/model.js";

const record=JSON.parse(readFileSync("contracts/context-v1.json"));
const scope={app:"demo",environment:"test",name:"诊断"};
const hour=3600000,from=record.run.startedAt,edge=from+hour-from%hour,until=from+24*hour;
const source={window:"24h",from,until};
const first={from,until:edge,runs:1000000,ok:999997,error:1,canceled:1,unknown:1,
  modelCalls:2000000,metered:1500000,input:1200000,output:450000,cached:4500,
  cacheReports:600000,priced:20000,costUsd:0,dropped:10};
const last={...first,from:edge+23*hour,until,priced:0,costUsd:null};
const summary=(buckets=[first,last])=>({version:2,demo:true,source,scope,buckets});

test("sparse UTC buckets keep clipped edges, empty gaps, and exact zero vs unknown",()=>{
  const {periods,totals,step}=rollup(summary(),"24h");
  assert.equal(step,hour);
  assert.equal(periods.length,25);
  assert.deepEqual(periods[0],{from,until:edge,metrics:first});
  assert.deepEqual(periods[1],{from:edge,until:edge+hour,metrics:null});
  assert.deepEqual(periods.at(-1),{from:last.from,until,metrics:last});
  assert.equal(totals.runs,2000000);
  assert.equal(totals.priced,20000);
  assert.equal(totals.costUsd,0);
  assert.equal(totals.dropped,20);
  assert.equal(rollup(summary([last])).totals.costUsd,null);
  assert.equal(rollup(summary([{...first,costUsd:1.234}])).totals.costUsd,1.234);
  for (const [window,hours,length] of [["1h",1,12],["24h",24,24],["7d",168,168],["30d",720,30]]) {
    const data=rollup({...summary([]),source:{window,from:0,until:hours*hour}},window);
    assert.equal(data.periods.length,length);
    assert.equal(data.totals.runs,0);
    assert.equal(data.totals.costUsd,null);
  }
});

test("invalid scope, duplicate intervals, unsafe totals and inconsistent counters fail closed",()=>{
  for (const invalid of [
    {...summary(),version:1},{...summary(),demo:"yes"},{...summary(),records:[]},
    {...summary(),scope:{...scope,tenant:"private"}},
    {...summary(),source:{...source,from:from-1}},
    summary([first,first]),summary([last,first]),summary([{...first,until:edge-1}]),
    summary([{...first,ok:0}]),summary([{...first,priced:first.metered+1}]),
  ]) assert.throws(()=>rollup(invalid));
  assert.throws(()=>rollup(summary(),"1h"),/source/);
  assert.throws(()=>rollup(summary([{...first,input:Number.MAX_SAFE_INTEGER},last])),/overflow/);
  assert.throws(()=>rollup(summary([{...first,costUsd:Number.MAX_VALUE},
    {...last,priced:1,costUsd:Number.MAX_VALUE}])),/overflow/);
});

test("a fixed detail query must match its response, scope, demo flag and half-open bounds",()=>{
  const query={from,until:edge}, parent=rollup(summary());
  const data={version:1,demo:true,source:{window:"detail",...query},rates:[],records:[record]};
  const load=partial=>bucketSnapshot({...data,...partial},query,parent);
  assert.equal(load({}).groups.get(parent.scope)[0].run.startedAt,from);
  assert.equal(load({records:[]}).count,0);
  assert.throws(()=>snapshot(data),/source/);
  assert.throws(()=>load({demo:false}),/source/);
  assert.throws(()=>load({source:{...data.source,until:edge+1}}),/source/);
  assert.throws(()=>bucketSnapshot(data,{from:from-1,until:edge},parent),/source/);
  assert.throws(()=>load({records:[record,record]}),/duplicate/);
  assert.throws(()=>load({records:Array(10001).fill(record)}),/limit/);
  for (const change of [{startedAt:edge},{startedAt:from-1},{app:"other"},{environment:"prod"},{name:"lookup"}])
    assert.throws(()=>load({records:[{...record,run:{...record.run,...change}}]}),/source/);
});

test("overflow retries partition only the original range, down to the second",()=>{
  const parts=smallerRanges({from:1,until:hour-1});
  assert.equal(parts.length,12);
  assert.deepEqual(parts[0],{from:1,until:300000});
  assert.deepEqual(parts.at(-1),{from:3300000,until:hour-1});
  assert.equal(smallerRanges(parts[1]).length,5);
  assert.deepEqual(smallerRanges({from:0,until:1000}),[]);
  assert.throws(()=>smallerRanges({from:0,until:24*hour+1}),/source/);
});
