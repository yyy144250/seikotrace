import {test} from "node:test";
import assert from "node:assert/strict";
import {createTracer, contextRecord, parseContextRecord} from "../dist/index.js";

test("record is a detached, minimal projection even when a caller includes application output",async()=>{
  const tracer = createTracer({app:"app",toolFields:{lookup:["rows"]}});
  const item = {ref:"private-key",text:'{"rows":["private-value"]}'};
  const {report} = await tracer.run("lookup",async run=>{
    await tracer.tool("lookup",t=>t.output(item));
    await tracer.model("ask",{provider:"demo",model:"mini"},async m=>{
      m.context([item]);
      await run.fetch(async()=>new Response())("http://localhost/v1/responses",{
        method:"POST",body:JSON.stringify({input:[{type:"function_call_output",output:item.text,call_id:item.ref}]})
      });
    });
  });
  const record = contextRecord({...report, value:"private-answer", insights:["private-note"]});
  assert.deepEqual(Object.keys(record),["version","run","flow"]);
  report.flow.sources[0].fields[0].name = "private-modification";
  report.run.spans[0].name = "private-tool";
  const json = JSON.stringify(record);
  assert.doesNotMatch(json,/private/);
  assert.deepEqual(parseContextRecord(JSON.parse(json)),record);
  for (const bad of [{...record,version:2},{...record,prompt:"private"},{...record,run:null},
    {...record,flow:{...record.flow,events:[]}}]) {
    assert.throws(()=>parseContextRecord(bad),/^TypeError: Invalid SeikoTrace context record$/);
  }
});
