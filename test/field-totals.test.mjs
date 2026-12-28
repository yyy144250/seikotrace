import {test} from "node:test";
import assert from "node:assert/strict";
import {analyzeContext, createContextAnalyzer, createTracer, contextRecord} from "../dist/index.js";
import {record} from "./fixtures.mjs";

test("do not impute unsampled values or count other tool names in a field total",async()=>{
  const text = '{"a":"中文","b":1,"private":"payload"}';
  const fields = {read:["a","b"],other:["a"]};
  const summary = analyzeContext(await Promise.all([
    record({text,fields,copies:2}),record({text}),record({text,fields,error:true}),record({text,fields,tool:"other"})
  ]));
  const [read,other] = summary.tools;
  assert.deepEqual(read.fields[0],{name:"a",runs:2,eligibleRuns:1,outputs:2,compactBytes:16,sentCompactBytes:48,reviewCompactBytes:24});
  assert.equal(read.outputs,3);
  assert.equal(other.fields[0].reviewCompactBytes,8);
  assert.doesNotMatch(JSON.stringify(summary),/private|中文|payload|traceId|toolId/);
});

test("same-name tools count twice but once per run, snapshots do not alias the accumulator",async()=>{
  const tracer = createTracer({app:"test",toolFields:{read:["n"]}});
  const {report} = await tracer.run("find",async()=>{
    for(const ref of ["a","b"]) await tracer.tool("read",h=>h.output({ref,text:'{"n":1e20}'}));
  });
  const collector = createContextAnalyzer();
  collector.add(contextRecord(report));
  const [f] = collector.summary().tools[0].fields;
  assert.equal(f.compactBytes,42);
  assert.equal(f.runs,1);
  assert.equal(f.outputs,2);
  f.name="leak";
  assert.equal(collector.summary().tools[0].fields[0].name,"n");
});
