import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { createTracer } from "../dist/index.js";

const ref = "test-secret-ref", text = "测试 secret";
const chat = {role:"tool",tool_call_id:ref,content:text};
const request = messages => ({method:"POST",body:JSON.stringify({messages})});
const trace = createTracer({app:"service"});
const execute = () => trace.tool("read", t => t.output({ref,text}));

test("actual loopback sees identical chat and Responses bodies, no usage is fabricated", async t => {
  const bodies = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    bodies.push(Buffer.concat(chunks).toString());
    res.writeHead(bodies.length === 1 ? 200 : 429,{"content-type":"text/event-stream"});
    res.end("data: secret\\n\\n");
  });
  server.listen(0,"127.0.0.1");
  t.after(()=>server.close());
  await once(server,"listening");
  const base = "http://127.0.0.1:" + server.address().port + "/v1";
  const a = request([chat,chat,{...chat,content:"summary"}]);
  const b = {method:"POST",body:JSON.stringify({input:[
    {type:"function_call_output",call_id:ref,output:[{type:"input_text",text}]}
  ]})};
  const { report } = await trace.run("send",async run=>{
    await execute();
    const send = run.fetch(fetch);
    const response = await send(base+"/chat/completions?secret",a);
    assert.equal(response.bodyUsed,false);
    assert.equal(await response.text(),"data: secret\\n\\n");
    assert.equal((await send(base+"/responses",b)).status,429);
  });
  assert.deepEqual(bodies,[a.body,b.body]);
  assert.equal(report.flow.sources[0].sentRequests,2);
  assert.equal(report.flow.sources[0].sentCopies,3);
  assert.equal(report.flow.sources[0].sentBytes,3*Buffer.byteLength(text));
  assert.equal(report.flow.events[0].unknown,1);
  assert.equal(report.flow.events[1].httpStatus,429);
  assert.equal(report.metrics.modelCalls,0);
  assert.ok(!JSON.stringify(report).includes("secret"));
});

test("unsupported bodies and network failures stay unknown; unrelated routes ignored", async()=>{
  const url = "http://localhost/v1/chat/completions";
  const {report} = await trace.run("send",async run=>{
    const send = run.fetch(async()=>new Response("ok"));
    await execute();
    await send(new Request(url,request([chat])));
    await send(url,{body:"invalid"});
    await send(url,{body:"a".repeat(4200000)});
    await send("http://localhost/unrelated",request([chat]));
    const error = new Error("offline");
    await assert.rejects(run.fetch(async()=>{throw error;})(url,request([chat])),e=>e===error);
  });
  assert.equal(report.flow.dropped,4);
  assert.equal(report.flow.events.length,0);
  assert.equal(report.flow.sources[0].sentCopies,0);
});

test("transport attribution uses the sources known at dispatch, including with concurrent calls",async()=>{
  const {report} = await trace.run("concurrent",async run=>{
    let release;
    const send = run.fetch(()=> new Promise(resolve=>{release=resolve;}));
    const inFlight = send("http://localhost/v1/chat/completions",request([chat]));
    await execute();
    release(new Response("ok"));
    await inFlight;
  });
  assert.equal(report.flow.sources[0].sentCopies,0);
  assert.equal(report.flow.events[0].unknown,1);
});
