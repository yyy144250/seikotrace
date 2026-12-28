import {test} from "node:test";
import assert from "node:assert/strict";
import {createTracer} from "../dist/index.js";

const model = {provider:"api",model:"demo"};
const t = createTracer({app:"cost", rates:[{...model, input:2,cached:1,output:3}]});
const ref = "ref", text = "x".repeat(5000);
const msg = {role:"tool",tool_call_id:ref,content:text};
const read = () => t.tool("read",h=>{h.input("same"); h.output({ref,text});});
const send = (run,messages) => run.fetch(async()=>new Response())("http://localhost/v1/chat/completions",{
  method:"POST",body:JSON.stringify({messages})
});

test("read once, send three times: separate within-request duplication and later turns", async()=>{
  const {report} = await t.run("review",async run=>{
    await read();
    await send(run,[msg,msg]);
    await send(run,[msg]);
    run.setStatus("ok");
  });
  const seen = new Map(report.insights.map(i=>[i.code,i]));
  assert.equal(seen.get("repeated_context").bytes,5000);
  assert.equal(seen.get("duplicate_in_request").bytes,5000);
  assert.equal(seen.has("repeated_tool"),false);
  assert.equal(report.metrics.costUsd,null);
});

test("repeated execution stays distinct from prepared-only context",async()=>{
  const {report} = await t.run("review",async()=>{
    await read();
    await t.tool("read",tool=>tool.input("same"));
    await t.model("ask",model,h=>h.context([{ref,text},{ref,text}]));
  });
  assert.deepEqual(report.insights.map(i=>i.code),[
    "missing_outcome","missing_usage","unverified_transport","repeated_tool"
  ]);
});

test("misses and failed work are visible, without inventing cache or cost",async()=>{
  const {report} = await t.run("review",async run=>{
    await t.model("ask",model,h=>h.setUsage({input:1,output:1}));
    await t.model("ask",{...model,model:"other"},h=>h.setUsage({input:1,output:1}));
    await assert.rejects(t.tool("lookup",()=>{throw Error("secret");}));
    run.setStatus("error");
  });
  assert.deepEqual(report.insights.map(i=>i.code),["business_failure","missing_cache","missing_rate","failed_tool"]);
  assert.equal(report.metrics.costUsd,null);
  assert.ok(!JSON.stringify(report).includes("secret"));
});
