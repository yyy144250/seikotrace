import {test} from "node:test";
import assert from "node:assert/strict";
import {setImmediate as pause} from "node:timers/promises";
import {createTracer, parseRun} from "../dist/index.js";

const model = {provider: "local", model: "small"};
const rate = {...model, input: 2, output: 3, cached: 1};
test("concurrent operations isolate parents, counts and mutable caller configuration", async () => {
  const rates = [{...rate}];
  const t = createTracer({app:"test", rates});
  rates[0].input = 420;
  const rows = await Promise.all(Array.from({length:16}, (_, i) => t.run("review", async run => {
    const value = await t.step("inspect", () => t.model("chat", {...model,secret:"private"}, async span => {
      await pause();
      span.setUsage({input:i, output:0, cached:0, text:"private"});
      return "private";
    }));
    run.setStatus(i % 2 === 0 ? "ok" : "error");
    return value;
  })));
  assert.equal(new Set(rows.map(r=>r.report.run.traceId)).size,16);
  for (const [i,{report,value}] of rows.entries()) {
    const [step, call] = report.run.spans;
    assert.equal(call.parentId, step.id);
    assert.equal(report.metrics.input,i);
    assert.equal(report.metrics.costUsd,2*i/1e6);
    assert.equal(report.metrics.ok,i%2 === 0 ? 1 : 0);
    assert.deepEqual(parseRun(report.run),report.run);
    assert.equal(value,"private");
    assert.ok(!JSON.stringify(report).includes("private"));
  }
});

test("unknown outcome, callback failures and cancellations stay distinct", async () => {
  const rows = [];
  const t = createTracer({app:"test", onRunEnd:async r=>{
    rows.push(r.run.status);
    r.run.status="ok";
    throw new Error("sink offline");
  }});
  const {report} = await t.run("review", () => 1);
  for (const err of [new Error("private"), new DOMException("stop","AbortError")]) {
    await assert.rejects(t.run("review", () => t.tool("throw", () => {throw err;})), e=>e===err);
  }
  assert.deepEqual(await t.flush(),{lost:3});
  assert.equal(report.run.status,"unknown");
  assert.deepEqual(rows,["unknown","error","canceled"]);
});

test("limits and unfinished async work never suppress the job or amend closed reports", async () => {
  const t = createTracer({app:"test",rates:[rate]});
  let finish;
  const {report} = await t.run("review", async run=>{
    finish = t.model("late",model,async h=>{await pause(); h.setUsage({input:1,output:1});});
    for (let n=0;n<260;n++) assert.equal(await t.tool("inspect",()=>n),n);
    run.setStatus("ok");
  });
  const snapshot = structuredClone(report);
  await finish;
  assert.deepEqual(snapshot,report);
  assert.equal(report.run.dropped,6);
  assert.equal(report.run.spans[0].status,"unknown");
  assert.equal(report.metrics.perSuccessUsd,null);
  assert.equal(await t.model("chat",model,()=>5),5);
});
