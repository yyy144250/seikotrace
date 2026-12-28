import { test } from "node:test";
import assert from "node:assert/strict";
import { createTracer, compareRuns } from "../dist/index.js";

const model = {provider:"demo", model:"test"};
const rates = [{...model,input:2,cached:1,output:5}];
const trace = createTracer({app:"review",rates});
const text = "x".repeat(5000), ref = "tool";
const item = {role:"tool", tool_call_id:ref,content:text};
const url = "http://localhost/v1/chat/completions";
const request = {method:"POST",body:JSON.stringify({messages:[item]})};

async function sample(attempts, tokens=2) {
  const {report} = await trace.run("scenario",async run => {
    run.setStatus("ok");
    await trace.tool("read", t=>t.output({ref,text}));
    await trace.model("ask",model,async m=>{
      for (const status of attempts) {
        const send = run.fetch(async()=>{
          if (!status) throw new Error("private-error");
          return new Response(null,{status});
        });
        await send(url,request).catch(()=>{});
      }
      m.setUsage({input:tokens,output:1,cached:0});
    });
  });
  return report;
}

test("a single final usage after HTTP or network retries cannot justify savings",async()=>{
  const baseline = await sample([200],500);
  assert.equal(baseline.metrics.coverage,"full");
  for (const attempts of [[503,200],[0,200],[200,200]]) {
    const result = await sample(attempts);
    assert.equal(result.metrics.coverage,"partial");
    assert.equal(result.metrics.perSuccessUsd,null);
    assert.equal(result.flow.transport.attempts,2);
    assert.equal(result.flow.transport.returned,attempts.filter(Boolean).length);
    assert.ok(result.insights.some(i=>i.code==="transport_gap"));
    assert.ok(!result.insights.some(i=>i.code==="repeated_context"));
    const pair = r=>[{caseId:"direct",run:JSON.parse(JSON.stringify(r.run))}];
    assert.equal(compareRuns(pair(baseline),pair(result),rates).savings,"inconclusive");
  }
});

test("late responses and network uncertainty cannot leave a full report",async()=>{
  let resolve, response;
  const {report} = await trace.run("scenario", async run=>{
    await trace.model("ask",model,m=>{
      response = run.fetch(()=>new Promise(r=>{ resolve = r; }))(url,request);
      m.setUsage({input:30,output:2,cached:0});
    });
  });
  assert.equal(report.metrics.coverage,"partial");
  const snapshot = JSON.stringify(report);
  resolve(new Response());
  await response;
  assert.equal(JSON.stringify(report),snapshot);
});

test("unmatched or unsupported tool data alone does not invalidate measured fees", async()=>{
  for (const body of [request.body, new Uint8Array([1])]) {
    const {report} = await trace.run("scenario",async run=>{
      await trace.model("ask",model,async m=>{
        await run.fetch(async()=>new Response())(url,{method:"POST",body});
        m.setUsage({input:20,output:2,cached:0});
      });
    });
    assert.equal(report.metrics.coverage,"full");
    assert.ok(report.insights.some(i=>i.code==="unmatched_context"));
  }
});

test("opaque attempts keep their place in the outgoing sequence and GET is ignored",async()=>{
  const {report} = await trace.run("scenario", async run=>{
    const send = run.fetch(async()=>new Response());
    await send(url,{method:"GET"});
    await send(url,{method:"POST",body:new Uint8Array([1])});
    await send(url,request);
  });
  assert.equal(report.flow.transport.attempts,2);
  assert.equal(report.flow.events[0].requestIndex,2);
});
