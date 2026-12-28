import {createTracer, contextRecord} from "../dist/index.js";
export const model = {provider:"demo",model:"mini"};
export const rates = [{...model,input:2,cached:1,output:4}];

export async function record({app="test", environment="dev", name="inspect", at=10, status="ok",
    calls=2, copies=1, tool="read", text="abc", fields, preparedOnly=false, error=false,
    input=10, unknown=false, metered=true}={}) {
  const t = createTracer({app,environment,toolFields:fields});
  const ref="ref";
  const {report} = await t.run(name, async run=>{
    await t.tool(tool,h=>h.output({ref,text}));
    for(let i=0;i<calls;i++) {
      await t.model("model",model,async h=>{
        h.context([{ref,text}]);
        if (metered) h.setUsage({input,output:1,cached:0});
        if (preparedOnly) return;
        const message = {role:"tool",tool_call_id:ref,content:text};
        const messages = Array(copies).fill(message);
        if (unknown) messages.push({...message,tool_call_id:"foreign"});
        await run.fetch(async()=>new Response(null,{status:error && i===0?503:200}))(
          "http://localhost/v1/chat/completions",{method:"POST",body:JSON.stringify({messages})});
      });
    }
    run.setStatus(status);
  });
  report.run.startedAt = at;
  return contextRecord(report);
}
