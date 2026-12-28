import {test} from "node:test";
import assert from "node:assert/strict";
import {createTracer} from "../dist/index.js";
import {ContextFlow} from "../dist/flow.js";

const message = {ref:"tool#secret",text:"这份数据 secret"};
test("copies in one input and across calls stay separate from tool execution",async()=>{
  const tracer = createTracer({app:"flow"});
  const {report} = await tracer.run("analysis",async()=>{
    await tracer.tool("lookup", tool=>{
      tool.input("secret");
      tool.output(message);
    });
    await tracer.model("first",{provider:"local",model:"demo"}, h=>h.context([message,message]));
    await tracer.model("last",{provider:"local",model:"demo"}, h=>h.context([
      message,{...message,text:"changed"},{...message,ref:"other"}]));
  });
  const source = report.flow.sources[0];
  assert.equal(report.metrics.toolCalls,1);
  assert.equal(source.preparedRequests,2);
  assert.equal(source.preparedCopies,3);
  assert.equal(source.preparedBytes,3*Buffer.byteLength(message.text));
  assert.equal(source.sentBytes,0);
  assert.equal(report.flow.events[1].unknown,2);
  assert.equal(report.flow.events[0].modelId,report.run.spans[1].id);
  assert.ok(!JSON.stringify(report).includes("secret"));
});

test("ambiguous refs, unrelated runs and modified results have no provenance",()=>{
  const flow = new ContextFlow();
  flow.commit(flow.capture("tool1","lookup",message.ref,message.text));
  flow.commit(flow.capture("tool2","lookup",message.ref,message.text));
  flow.begin("sent",[message],0)(200);
  const report = flow.close();
  assert.equal(report.events[0].unknown,1);
  assert.equal(report.dropped,1);
  assert.equal(report.sources[0].sentCopies,0);
  flow.observe("sent",[message],0);
  assert.equal(report.events.length,1);
});

test("failed tools, ambiguous replays and oversized inputs fail closed",async()=>{
  const t = createTracer({app:"test"});
  const {report} = await t.run("test", async()=>{
    await assert.rejects(t.tool("lookup", tool=>{
      tool.input("shared"); tool.output(message); throw new Error("oops");
    }));
    await t.tool("lookup", tool=>{tool.input("shared");tool.output({...message,text:"x".repeat(2100000)});});
  });
  assert.equal(report.run.spans[1].repeated,true);
  assert.equal(report.flow.sources.length,0);
  assert.equal(report.flow.dropped,1);
  const other = await t.run("test",()=>t.tool("lookup",tool=>tool.input("shared")));
  assert.equal(other.report.run.spans[0].repeated,false);
});
