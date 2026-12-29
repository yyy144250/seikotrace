// Standalone smoke test. Only the local model and its usage are simulated.
import assert from "node:assert/strict";
import {once} from "node:events";
import {lstat} from "node:fs/promises";
import {createServer} from "node:http";
import {join} from "node:path";
import type {BaseMessage} from "@langchain/core/messages";
import type {ChatResult} from "@langchain/core/outputs";
import pg from "pg";
import {contextRecord, createTracer, createBatchExporter} from "seikotrace";
import {createPostgresStore} from "seikotrace/postgres";
import {z} from "zod";
import {startWorkbench} from "seikotrace/ui";

// Disable optional tracing before loading LangChain, even in a configured developer shell.
for (const key of ["LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING",
  "LANGSMITH_TRACING_V2", "LANGCHAIN_VERBOSE"]) delete process.env[key];
const {createAgent, tool} = await import("langchain");
const {BaseChatModel} = await import("@langchain/core/language_models/chat_models");
const {AIMessage, ToolMessage} = await import("@langchain/core/messages");

const scope = {tenant:"demo", app:"support", environment:"demo", name:"answer"};
const model = {provider:"demo", model:"mini"};
const rates = [{...model, input:2, cached:2, output:4}];

async function testPool() {
  const {PGHOST:host, PGDATABASE:database, PGPORT, PGUSER:user} = process.env;
  const port = Number(PGPORT);
  if (!host?.startsWith("/") || !database || !/^seikotrace_test_[a-f0-9]{16}$/.test(database) ||
      !user || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Explicit temporary PostgreSQL configuration required");
  const dir = await lstat(host);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o777) !== 0o700 ||
      !(await lstat(join(host, ".s.PGSQL." + port))).isSocket())
    throw new Error("Expected a private local PostgreSQL socket");
  return new pg.Pool({host, port, database, user, ssl:false, connectionTimeoutMillis:5000, statement_timeout:10000});
}

// The peer only knows the messages it receives. The order data belongs to the tool.
async function simulator() {
  const path = "/v1/chat/completions";
  const server = createServer(async (req,res) => {
    if (req.method !== "POST" || req.url !== path) return res.writeHead(404).end();
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8192) throw new Error();
        chunks.push(chunk);
      }
      const {messages} = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const last = messages.at(-1);
      const answer = last.role === "tool";
      const reply = answer ? {content:"Order status: " + last.content}
        : {content:"", tool_calls:[{id:"lookup", type:"tool_call", name:"order_status", args:{order:"A17"}}]};
      const input = answer ? 30 : 10, output = answer ? 4 : 6;
      res.writeHead(200, {"content-type":"application/json"}).end(JSON.stringify({...reply,
        usage_metadata:{input_tokens:input, output_tokens:output, total_tokens:input + output,
          input_token_details:{cache_read:0}}}));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {server, url:"http://127.0.0.1:" + address.port + path};
}

function supportAgent(url: string, send: typeof fetch) {
  class LocalModel extends BaseChatModel {
    _llmType() { return model.model; }
    getLsParams() {
      return {ls_model_type:"chat" as const, ls_provider:model.provider, ls_model_name:model.model};
    }
    bindTools() { return this; }
    async _generate(messages: BaseMessage[]): Promise<ChatResult> {
      const body = JSON.stringify({messages:messages.map(m => ToolMessage.isInstance(m)
        ? {role:"tool", tool_call_id:m.tool_call_id, content:m.content}
        : AIMessage.isInstance(m) ? {role:"assistant", content:m.content, tool_calls:m.tool_calls}
        : {role:"user", content:m.content})});
      const response = await send(url, {method:"POST", headers:{"content-type":"application/json"},
        body, signal:AbortSignal.timeout(5000), redirect:"error"});
      if (!response.ok) throw new Error("Local model failed");
      const message = new AIMessage(await response.json());
      return {generations:[{message, text:message.text}]};
    }
  }
  const orders = new Map([["A17", "shipped"]]);
  const lookup = tool(({order}) => orders.get(order) ?? "unknown", {
    name:"order_status", description:"Look up an order", schema:z.object({order:z.string()}),
  });
  return createAgent({model:new LocalModel({disableStreaming:true}), tools:[lookup]});
}

function invoke(tracer:ReturnType<typeof createTracer>, url:string) {
  return tracer.run(scope.name, async run => {
    const agent = supportAgent(url, run.fetch(fetch));
    const result = await agent.invoke({messages:[{role:"user", content:"Where is order A17?"}]},
      {callbacks:[run.langchain(model)]});
    const answer = result.messages.at(-1)?.content;
    run.setStatus(answer === "Order status: shipped" ? "ok" : "error");
    return answer;
  });
}

// Real Agent, tool and loopback requests. Only the model and metering are fixtures.
async function load(pool: pg.Pool, url: string) {
  const store = createPostgresStore(pool, scope);
  let batches = 0;
  const exporter = createBatchExporter(async rows => {
    batches++;
    return store.appendMany(rows);
  }, {batchSize:32,intervalMs:200});
  const tracer = createTracer({app:scope.app, environment:scope.environment, onRunEnd:exporter.onRunEnd});
  const ids:string[] = [];
  let active = 0, peak = 0;
  const started = performance.now();
  try {
    for (let wave=0; wave<4; wave++) {
      await Promise.all(Array.from({length:128},async () => {
        peak = Math.max(peak,++active);
        try {
          const {value, report} = await invoke(tracer,url);
          assert.equal(value,"Order status: shipped");
          assert.equal(report.metrics.toolCalls,1);
          assert.equal(report.flow.sources[0]?.sentCopies,1);
          assert.equal(report.flow.transport?.attempts,2);
          ids.push(report.run.traceId);
        } finally { active--; }
      }));
    }
    assert.deepEqual(await tracer.flush(),{lost:0});
  } finally {
    assert.equal(await exporter.close(30000),true);
  }
  const stats = exporter.stats();
  assert.equal(stats.delivered,512);
  assert.equal(peak,128);
  assert.ok(batches < ids.length);
  console.log(JSON.stringify({agent:"typescript",peak,batches,ids,stats,elapsedMs:Math.round(performance.now()-started)}));
}

async function verify(pool: pg.Pool, url: string) {
  const store = createPostgresStore(pool, scope);
  const tracer = createTracer({app:scope.app, environment:scope.environment, rates, onRunEnd:store.onRunEnd});
  const now = Date.now();
  const window = {from:now - 3600000, until:now + 60000, step:300000, rates};
  const before = await store.summary(window);

  const {value,report} = await invoke(tracer,url);
  assert.deepEqual(await tracer.flush(), {lost:0});
  assert.equal(value,"Order status: shipped");
  assert.equal(report.metrics.toolCalls,1);
  assert.equal(report.flow.sources[0]?.sentCopies,1);
  const from = report.run.startedAt;
  const records = await store.read({from, until:from + 1, limit:10001});
  const record = contextRecord(report);
  assert.deepEqual(records.find(row => row.run.traceId === report.run.traceId),record);

  const after = await store.summary(window);
  const expected = {runs:1, ok:1, modelCalls:2, metered:2, priced:2, input:40, output:10} as const;
  for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
    const total = (summary: typeof after) => summary.buckets.reduce((n,b) => n + b[key],0);
    assert.equal(total(after) - total(before),expected[key],key);
  }
  assert.equal(await store.append(record),0);
  assert.deepEqual(await store.summary(window),after);
  const ui = await startWorkbench({read:store.read, summary:store.summary, demo:true});
  try {
    const address = new URL(ui.url);
    const get = async (query:string) => {
      const res = await fetch(address.origin + "/api/snapshot?" + query, {
        headers:{Authorization:"Bearer " + address.hash.slice(1)}, redirect:"error",
        signal:AbortSignal.timeout(10000),
      });
      assert.equal(res.status,200);
      return res.json();
    };
    const trend = await get("window=1h");
    assert.equal(trend.version,2);
    assert.ok(!("records" in trend));
    const slot = trend.buckets.find((b:{from:number;until:number})=>b.from<=from && b.until>from);
    const detail = await get("from="+slot.from+"&until="+slot.until);
    assert.equal(detail.records.length,slot.runs);
    assert.deepEqual(detail.records.find((r:typeof record)=>r.run.traceId===record.run.traceId),record);
  } finally {
    await new Promise<void>(resolve=>ui.server.close(()=>resolve()));
  }
  console.log(JSON.stringify({agent:"typescript", metering:"simulated", added:expected, replayInserted:0}));
}

async function main() {
  const pool = await testPool();
  try {
    const {server,url} = await simulator();
    try { await (process.argv[2] === "--load" ? load : verify)(pool,url); }
    finally { server.close(); }
  } finally { await pool.end(); }
}

main().catch(() => {
  console.error("TypeScript Agent failed. Check the private test database, migration and fixture assertions.");
  process.exitCode = 1;
});
