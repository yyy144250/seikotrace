import assert from "node:assert/strict";
import test from "node:test";
import { createTracer, contextTimeline, formatReport } from "../dist/index.js";

test("attribute first, carried and duplicate bytes once in dispatch order despite reversed returns", async()=>{
  const tracer = createTracer({app:"test"});
  const first = {ref:"a",text:"🍵"}, second = {ref:"b",text:"举例"};
  const {report} = await tracer.run("sample",async run=>{
    await tracer.tool("read", t=>t.output(first));
    await tracer.tool("read", t=>t.output(second));
    let finish;
    const send = (fn,...messages) => run.fetch(fn)("http://localhost/v1/responses",{
      method:"POST",body:JSON.stringify({input:messages.map(m=>({
        type:"function_call_output",call_id:m.ref,output:m.text,
      }))})
    });
    const pending = send(()=>new Promise(r=>{finish = r;}), first, first);
    await send(async()=>new Response(), first, first, second, {ref:"a",text:"changed"});
    finish(new Response(null,{status:429}));
    await pending;
  });
  const snapshot = JSON.stringify(report);
  const rows = contextTimeline(report.flow);
  assert.deepEqual(rows.map(r=>[r.requestIndex,r.httpStatus,r.firstSeenBytes,r.carriedBytes,r.duplicateBytes,r.matchedBytes,r.unknown]),
    [[1,429,4,0,4,8,0],[2,200,6,4,4,14,1]]);
  assert.equal(rows[1].tools.length,2);
  assert.deepEqual(rows[1].tools.map(t=>t.copies),[2,1]);
  assert.equal(rows.reduce((n,r)=>n+r.matchedBytes,0),report.flow.sources.reduce((n,s)=>n+s.sentBytes,0));
  assert.match(formatReport(report),/#2 · HTTP 200.*首次 6.*跨请求 4.*同次重复 4.*未匹配 1/);
  assert.equal(JSON.stringify(report),snapshot);
});

test("a callback with no observed request never becomes an HTTP turn", async()=>{
  const tracer = createTracer({app:"test"});
  const {report} = await tracer.run("example",()=>tracer.model("test",{provider:"api",model:"model"},m=>m.context([])));
  assert.deepEqual(contextTimeline(report.flow),[]);
  assert.doesNotMatch(formatReport(report),/HTTP 200/);
});
