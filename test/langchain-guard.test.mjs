import test from "node:test";
import assert from "node:assert/strict";
import { compareRuns, createTracer } from "../dist/index.js";

const model = {provider:"local",model:"demo"};
const rates = [{...model,input:2,cached:1,output:3}];
const tracer = createTracer({app:"review",rates});
const counts = n => ({input_tokens:n,output_tokens:0,input_token_details:{cache_read:0}});
const choice = n => ({message:{usage_metadata:counts(n)}});

async function capture(job) {
  const {report} = await tracer.run("check", run => {
    run.setStatus("ok");
    const cb = run.langchain(model);
    cb.handleChatModelStart({},[[]],"first");
    job(cb);
  });
  return report;
}

test("a late completion cannot settle a new attempt with a reused ID", async () => {
  const report = await capture(cb => {
    cb.handleLLMEnd({usage:counts(2)},"first");
    cb.handleLLMStart({},[],"first");
    cb.handleLLMEnd({usage:counts(2)},"first");
    cb.handleLLMEnd({usage:counts(1000)},"first");
    cb.handleLLMStart({},[],"retry");
    cb.handleLLMEnd({usage:counts(50)},"retry");
  });
  assert.deepEqual([report.metrics.modelCalls,report.metrics.input,report.metrics.dropped],[2,52,1]);
  assert.equal(report.metrics.coverage,"partial");
});

test("ambiguous concurrent IDs invalidate both completions, wrong kinds leave the model open", async () => {
  const report = await capture(cb => {
    cb.handleLLMStart({},[],"first");
    cb.handleLLMEnd({usage:counts(2)},"first");
    cb.handleLLMStart({},[],"retry");
    cb.handleToolError(new Error("private"),"retry");
    cb.handleChainEnd({},"retry");
    cb.handleLLMEnd({usage:counts(70)},"retry");
  });
  assert.deepEqual(report.run.spans.map(s=>s.status),["unknown","ok"]);
  assert.equal(report.metrics.input,70);
  assert.equal(report.metrics.dropped,3);
  assert.doesNotMatch(JSON.stringify(report),/private/);
});

test("disagreeing totals keep diagnostic counts but cannot establish a saving", async () => {
  const base = await capture(cb => cb.handleLLMEnd({usage:counts(500)},"first"));
  for (const result of [
    {generations:[[choice(2)]],llmOutput:{usage:counts(1000)}},
    {usage:{...counts(2),promptTokens:2,completionTokens:8}},
    {generations:[[choice(2),choice(7)],[choice(3)]],llmOutput:{usage:counts(5)}},
    {generations:[[choice(2),choice(7)],[{}]],llmOutput:{usage:counts(5)}},
    {generations:[[choice(2)],[choice(3)]],llmOutput:{usage:counts(6)}},
  ]) {
    const current = await capture(cb => cb.handleLLMEnd(result,"first"));
    assert.equal(current.metrics.coverage,"partial");
    assert.equal(current.metrics.dropped,1);
    assert.equal(current.metrics.perSuccessUsd,null);
    const pair = report => [{caseId:"same",run:report.run}];
    const compared = compareRuns(pair(base),pair(current),rates);
    assert.equal(compared.savings,"inconclusive");
    assert.deepEqual(compared.blockers,["incomplete_cost"]);
  }
});

test("only a true framework cache hit in the fifth argument bypasses old usage", async () => {
  const result = {generations:[[choice(1000)]],llmOutput:{usage:counts(1000)}};
  const local = await capture(cb => cb.handleLLMEnd(result,"first",undefined,[],{cached:true}));
  assert.deepEqual(local.run.spans[0].usage,{input:0,output:0});
  assert.equal(local.metrics.costUsd,0);
  assert.equal(local.metrics.coverage,"full");
  const provider = await capture(cb => cb.handleLLMEnd(
    {usage:{...counts(1000),input_token_details:{cache_read:500}}},
    "first",undefined,[],{cached:"true"}));
  assert.equal(provider.metrics.cached,500);
  assert.equal(provider.metrics.costUsd,0.0015);
  assert.equal(provider.metrics.coverage,"full");
});
