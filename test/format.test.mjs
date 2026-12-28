import assert from "node:assert/strict";
import test from "node:test";
import { createTracer, compareRuns, formatReport, formatComparison } from "../dist/index.js";

const model = {provider:"test", model:"model"};
const rates = [{...model, input:1, cached:1, output:2}];

async function example(toolFields, sent, ok) {
  const tracer = createTracer({app:"demo",rates,toolFields});
  return (await tracer.run("lookup", async run => {
    const item = {ref:"private-id", text:JSON.stringify({data:"私密",otherKey:"secret"})};
    await tracer.tool("search", h => h.output(item));
    await tracer.model("chat", model, async h => {
      h.context([item]);
      if (sent) await run.fetch(async()=>new Response())("http://localhost/v1/responses", {
        method:"POST", body:JSON.stringify({input:[{type:"function_call_output",call_id:item.ref,output:item.text}]})
      });
      h.setUsage({input:ok?20:10,output:5});
    });
    run.setStatus(ok?"ok":"error");
  })).report;
}

test("opted-in field names and UTF-8 sizes appear next to the matching outgoing request", async () => {
  const report = await example({search:["data"]}, true, true);
  assert.deepEqual(report.flow.sources[0].fields, [{name:"data",bytes:8}]);
  const formatted = formatReport(report);
  assert.match(formatted,/出站 1 份.*#1/);
  assert.match(formatted,/data 8 字节/);
  assert.doesNotMatch(formatted + JSON.stringify(report),/私密|private-id|otherKey|secret/);
  const unverified = await example(undefined, false, true);
  assert.equal("fields" in unverified.flow.sources[0], false);
  assert.match(formatReport(unverified), /未核实出站/);
  const empty = (await createTracer({app:"demo"}).run("empty",()=>{})).report;
  assert.match(formatReport(empty), /已知输入 未知.*输出 未知/);
});

test("readable comparison identifies cheaper failed cases without endorsing them", async () => {
  const before = await example(undefined,true,true), after = await example(undefined,true,false);
  const text = formatComparison(compareRuns([{caseId:"demo",run:before.run}],[{caseId:"demo",run:after.run}],rates));
  assert.match(text,/暂不能确认节省/);
  assert.match(text,/原先成功的案例失败了/);
  assert.match(text,/demo · 成功 → 失败 · 输入变化 -10/);
});
