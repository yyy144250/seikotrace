import {test} from "node:test";
import assert from "node:assert/strict";
import {createTracer, parseRun} from "../dist/index.js";
import {parseFlow} from "../dist/validate-flow.js";

const model = {provider:"local", model:"demo"};
const url = "https://example.invalid/v1/responses";
const item = {ref:"private-ref", text:'{"n":1e20}'};
const body = JSON.stringify({input:Array(2).fill({
  type:"function_call_output", call_id:item.ref, output:item.text,
})});

async function sample() {
  const trace = createTracer({app:"test", toolFields:{read:["n"]}});
  const {report} = await trace.run("inspect", async run => {
    await trace.tool("read", t => t.output(item));
    await trace.model("ask", model, async m => {
      m.context([item, item]);
      m.context([item, {...item, text:"changed"}]);
      let finish;
      const first = run.fetch(() => new Promise(resolve => { finish = resolve; }))(url, {body});
      await run.fetch(async () => new Response())(url, {body});
      finish(new Response(null, {status:429}));
      await first;
    });
  });
  return {run:parseRun(report.run), flow:JSON.parse(JSON.stringify(report.flow))};
}

const invalid = {name:"TypeError", message:"Invalid SeikoTrace flow"};
function rejectChanges({flow, run}, changes) {
  for (const change of changes) {
    const copy = structuredClone(flow);
    change(copy);
    assert.throws(() => parseFlow(copy, run), invalid, String(change));
  }
}

test("rebuild counts for multiple callbacks, duplicates and reversed HTTP returns without retaining input", async () => {
  const {run, flow} = await sample();
  const snapshot = structuredClone({run, flow});
  const parsed = parseFlow(flow, run);
  assert.deepEqual(parsed, flow);
  assert.deepEqual(parsed.events.slice(2).map(e => e.requestIndex), [2, 1]);
  const source = parsed.sources[0];
  assert.deepEqual([source.preparedCopies, source.preparedRequests, source.sentCopies, source.sentRequests], [3,2,4,2]);
  assert.equal(source.fields[0].bytes, 21);
  parsed.events[0].toolIds.pop();
  source.fields[0].name = "changed";
  parsed.transport.errors = 0;
  assert.deepEqual({run, flow}, snapshot);
  delete flow.transport; // older v1
  assert.deepEqual(parseFlow(flow, run), flow);
  rejectChanges({flow, run}, [f => f.events[2].requestIndex = 3]);
});

test("bind sources to this run's successful tool outputs and verify all six declared totals", async () => {
  const report = await sample();
  const {flow, run} = report;
  const other = await sample();
  assert.throws(() => parseFlow(other.flow, run), invalid);
  rejectChanges(report, [
    f => f.sources.push(f.sources[0]), f => f.sources.length = 0,
    f => f.sources[0].toolId = run.spans[1].id, f => f.sources[0].name = "other",
    f => f.sources[0].bytes++, f => f.events[0].toolIds[0] = other.flow.sources[0].toolId,
    f => f.events[0].modelId = run.spans[0].id, f => delete f.events[0].modelId,
    f => f.events[2].modelId = run.spans[1].id,
    f => f.events[0].requestIndex = 1, f => f.events[0].httpStatus = 200,
    ...["preparedCopies","preparedRequests","preparedBytes","sentCopies","sentRequests","sentBytes"]
      .flatMap(key => [f => f.sources[0][key]++, f => delete f.sources[0][key]]),
  ]);
  run.spans[0].status = "error";
  assert.throws(() => parseFlow(flow, run), invalid);
  run.spans[0].status = "ok";
  delete run.spans[0].outputBytes;
  assert.throws(() => parseFlow(flow, run), invalid);
});

test("reject impossible HTTP counts, indexes, statuses and unmarked transport gaps", async () => {
  const report = await sample();
  rejectChanges(report, [
    f => f.events[2].httpStatus = 99, f => f.events[2].httpStatus = 600,
    f => f.events[2].httpStatus = 429, f => delete f.events[2].httpStatus,
    f => f.events[2].requestIndex = 0, f => f.events[2].requestIndex = 1,
    f => f.events[2].requestIndex = 3, f => delete f.events[2].requestIndex,
    f => f.transport.attempts++, f => f.transport.attempts--,
    f => f.transport.returned++, f => f.transport.returned--,
    f => f.transport.errors = 0, f => f.transport.errors = 2, f => f.transport.errors = -1,
    f => f.localHits = 1,
  ]);
  delete report.run.dropped;
  assert.throws(() => parseFlow(report.flow, report.run), invalid);
});

test("opaque, failed and local cache requests preserve real gaps", async () => {
  const trace = createTracer({app:"test"});
  const {report} = await trace.run("inspect", async run => {
    const cb = run.langchain(model);
    cb.handleChatModelStart({}, [[]], "local");
    cb.handleLLMEnd({}, "local", undefined, undefined, {cached:true});
    await run.fetch(async () => new Response(null, {status:500}))(url, {body:new Uint8Array([1])});
    await assert.rejects(run.fetch(async () => { throw new Error(); })(url, {body}));
    await run.fetch(async () => new Response())(url, {body});
  });
  const run = parseRun(report.run), flow = report.flow;
  assert.equal(flow.localHits, 1);
  assert.equal(flow.events.at(-1).requestIndex, 3);
  assert.deepEqual(parseFlow(flow, run), flow);
  rejectChanges({flow, run}, [f => f.dropped--, f => f.transport.errors++, f => f.localHits++]);
});

test("reject unapproved fields at every level, malformed arrays and unsafe numbers with a fixed error", async () => {
  const report = await sample();
  for (const value of [null, 1, [], {}, new Proxy({}, {ownKeys(){ throw Error("private"); }})]) {
    assert.throws(() => parseFlow(value, report.run), invalid);
  }
  rejectChanges(report, [
    f => f.version++, f => f.dropped = -1, f => f.events[0].unknown = 0.5,
    f => f.events[0].unknown = Number.MAX_SAFE_INTEGER + 1, f => delete f.events[0].unknown,
    f => f.sources[0].fields[0].bytes = 0, f => f.sources[0].fields[0].name = "constructor",
    f => f.sources[0].fields[0].name = "sk-private", f => f.sources[0].fields.push(f.sources[0].fields[0]),
    f => f.sources[0].fields = [], f => f.sources[0].fields[0].bytes = 100000,
    f => f.events = Array(513).fill(f.events[0]), f => f.events[0].toolIds = Array(257).fill(f.sources[0].toolId),
    f => delete f.events[0], f => Object.setPrototypeOf(f, {private:true}),
    f => Object.defineProperty(f, "dropped", {get(){ throw Error("private"); }}),
    f => f.text = "private", f => f.sources[0].ref = "private", f => f.sources[0].fields[0].value = "private",
    f => f.events[0].content = "private", f => f.events[0].toolIds.extra = "private",
    f => f.transport.headers = "private",
  ]);
});
