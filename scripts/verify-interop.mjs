// Optional cross-language check. The Python SDK itself does not need Node.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  analyzeContext, compareContext, contextRecord, createJournal, createTracer,
  parseContextRecord, summarize,
} from "../dist/index.js";

const [python, work, ...apps] = process.argv.slice(2);
const pythonCheck = fileURLToPath(new URL("./verify-interop.py", import.meta.url));
const rates = [{provider:"demo", model:"mini", input:2, cached:2, output:4}];

// Generate a real TS record, including two copies in one request and Unicode.
const log = createJournal(join(work, "node.jsonl"));
const tracer = createTracer({app:"node", toolFields:{lookup:["rows"]}});
const {report} = await tracer.run("test", async run => {
  const item = {ref:"external-reference", text:JSON.stringify({rows:["测试"]})};
  await tracer.tool("lookup", tool => tool.output(item));
  await tracer.model("chat", {provider:"demo",model:"mini"}, async model => {
    model.context([item, item]);
    const message = {role:"tool",tool_call_id:item.ref,content:item.text};
    const send = run.fetch(async () => new Response(null, {status:200}));
    await send("https://example.invalid/v1/chat/completions", {
      method:"POST", body:JSON.stringify({messages:[message, message]}),
    });
    model.setUsage({input:42, output:8, cached:7, reasoning:2});
  });
  run.setStatus("ok");
});
await log.append(report);
const expected = contextRecord(report);
const result = JSON.parse(execFileSync(python, ["-I", pythonCheck, work, ...apps], {
  input:JSON.stringify(rates), encoding:"utf8", env:{PATH:process.env.PATH, HOME:work},
}));
assert.deepEqual(result.node.record, expected);
assert.deepEqual(result.node.metrics, summarize([report.run], rates));
assert.equal(result.node.reviewBytes, analyzeContext([expected]).reviewBytes);

for (const app of apps) {
  const cases = JSON.parse(await readFile(join(work, app + ".json"), "utf8"));
  const records = [];
  for await (const record of createJournal(join(work, app + ".jsonl")).read()) records.push(record);
  assert.deepEqual(records, ["baseline","optimized","clipped"].map(k=>parseContextRecord(cases[k])));
  const summary = analyzeContext(records);
  const pythonSummary = result[app].summary;
  assert.equal(summary.completeRuns, 3);
  assert.deepEqual(pythonSummary.metrics, summarize(records.map(r=>r.run), rates));
  for (const key of ["ok","error","matchedRequests","sentBytes","reviewBytes","completeRuns"])
    assert.equal(pythonSummary[key], summary[key], key);
  const pair = record => [{caseId:"fixed-case", record}];
  for (const mode of ["optimized", "clipped"]) {
    const js = compareContext(pair(cases.baseline), pair(cases[mode]), rates);
    const py = result[app][mode];
    assert.equal(js.verdict, mode === "optimized" ? "observed" : "regression");
    for (const key of ["verdict", "contextComplete", "sentDeltaBytes", "reviewDeltaBytes", "tools"])
      assert.deepEqual(py[key], js[key], key);
    assert.equal(py.costDeltaUsd, js.business.costDeltaUsd);
    assert.equal(py.inputDelta, js.business.cases[0].inputDelta);
  }
  console.log(app + ": verified bidirectional v1 logs, cost, reduction and regression");
}
