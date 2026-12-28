import {strict as assert} from "node:assert";
import {createContextAnalyzer, createTracer, contextRecord} from "../dist/index.js";

// Record real SDK events but use an in-memory transport. Timings exclude fixture
// creation, I/O, network and model inference. Keep one tracer per service config.
const tracer = createTracer({app:"bench",toolFields:{read:["n"]}});
const item = {ref:"a",text:'{"n":"一二三"}'};
const message = {role:"tool",tool_call_id:item.ref,content:item.text};
const body = JSON.stringify({messages:[message,message]});
const lines = [];
for (let i = 0; i < 10000; i++) {
  const {report} = await tracer.run("review",async run=>{
    const send=run.fetch(async()=>new Response());
    await tracer.tool("read",h=>h.output(item));
    for (let j = 0; j < 2; j++) {
      await tracer.model("chat",{model:"demo",provider:"local"},async h=>{
        h.context([item,item]);
        await send("http://localhost/v1/chat/completions",{method:"POST",body});
        h.setUsage({input:40,output:10,cached:0});
      });
    }
    run.setStatus("ok");
  });
  lines.push(JSON.stringify(contextRecord(report)));
}

function measure(rows) {
  const start = performance.now();
  const analyzer = createContextAnalyzer();
  for (const line of rows) analyzer.add(JSON.parse(line));
  const s = analyzer.summary();
  const elapsed = performance.now()-start;
  assert.deepEqual([s.runs,s.completeRuns,s.sentBytes,s.reviewBytes],
    [rows.length,rows.length,68*rows.length,51*rows.length]);
  assert.equal(s.tools[0].fields[0].reviewCompactBytes,33*rows.length);
  return Math.round(elapsed);
}

measure(lines.slice(0,1000));
const timesMs=Array.from({length:5},()=>measure(lines));
console.log(JSON.stringify({node:process.version,os:process.platform,arch:process.arch,runs:lines.length,
  mode:"in-memory JSON parse, validate, aggregate and summarize",timesMs,
  medianMs:[...timesMs].sort((a,b)=>a-b)[2]},null,2));
