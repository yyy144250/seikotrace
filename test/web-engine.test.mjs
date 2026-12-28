import {test} from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {analyzeContext, summarize, contextTimeline} from "../dist/index.js";
import {contextTimeline as webTimeline} from "../dist/web/engine.js";
import {snapshot, report, windowed} from "../dist/web/model.js";

const row = JSON.parse(readFileSync("contracts/context-v1.json"));
const rates = [{provider:"demo",model:"mini",input:2,cached:1,output:4}];
const data = records => ({version:1,records,rates,demo:true});
test("the wheel's browser engine and Node compute the same v1 facts",()=>{
  const result = report([row],rates);
  assert.deepEqual(result.metrics, summarize([row.run],rates));
  assert.deepEqual(result.context, analyzeContext([row]));
  assert.deepEqual(webTimeline(row.flow), contextTimeline(row.flow));
  assert.equal(result.context.reviewBytes,36);
  assert.equal(result.metrics.costUsd,0.000488);
  assert.equal(report([row],[]).metrics.costUsd,null);
});
test("local snapshot scopes, time windows, invalid input and duplicate defense",()=>{
  const second = structuredClone(row);
  second.run.traceId="1".repeat(32);
  second.run.environment="prod";
  const db = snapshot(data([row,second]));
  assert.equal(db.groups.size,2);
  assert.equal(windowed([row],1,row.run.startedAt+86400000).length,1);
  assert.equal(windowed([row],1,row.run.startedAt+86400001).length,0);
  assert.throws(()=>snapshot(data([row,row])),/duplicate/);
  assert.throws(()=>snapshot(data([{...row,raw:"no"}])));
  assert.throws(()=>snapshot({...data([]),version:2}));
  assert.throws(()=>snapshot({...data([]),rates:[...rates,...rates]}));
});
