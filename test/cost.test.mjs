import assert from "node:assert/strict";
import test from "node:test";
import { estimate, summarize, validateRates } from "../dist/cost.js";

const identity = {provider: "local", model: "org/demo"};
const rate = {...identity, input: 2, cached: 1, output: 4};
const usage = {input: 1000, output: 100, cached: 400, reasoning: 80};
const call = {id: "1", name: "ask", kind: "model", status: "ok", startMs: 0, durationMs: 7, ...identity, usage};
const run = {status: "ok", durationMs: 12, spans: [call]};

test("price includes each token once and only matches exact provider and model", () => {
  assert.equal(estimate(call, [rate]), 0.002);
  assert.equal(estimate({...call, status: "error"}, [rate]), 0.002);
  assert.equal(estimate({...call, kind: "tool"}, [rate]), null);
  assert.equal(estimate(call, [{...rate, provider: "Local"}, {...rate, model: "demo"}]), null);
  assert.equal(estimate({...call, usage: {input: 0, output: 1}}, [rate]), 0.000004);
  const noSplit = {...call, usage: {input: 1000, output: 100}};
  assert.equal(estimate(noSplit, [rate]), null);
  assert.equal(estimate(noSplit, [{...rate, cached: 2}]), 0.0024);
  assert.equal(estimate({...call, usage: {...usage, cached: 0}}, [rate]), 0.0024);
});

test("unsupported and duplicate rates fail upfront; zero is an explicit price", () => {
  for (const value of [-1, NaN, Infinity, null, undefined, "1", 1e-7, 1e6 + 1]) {
    for (const key of ["input", "cached", "output"]) {
      assert.throws(() => validateRates([{...rate, [key]: value}]), RangeError);
    }
  }
  for (const rates of [null, {}, [null], [{...rate, provider: ""}], [{...rate, model: ""}], [rate, rate]]) {
    assert.throws(() => validateRates(rates), TypeError);
  }
  const free = {...identity, input: 0, cached: 0, output: 0};
  const m = summarize([run], [free]);
  assert.deepEqual([m.priced, m.costUsd, m.perSuccessUsd, m.coverage], [1, 0, 0, "full"]);
  assert.equal(estimate({...call, usage: undefined}, [free]), null);
  assert.equal(estimate({...call, usage: {input: 0, output: 0}}, [rate]), 0);
});

test("invalid or missing usage is not priced, and empty cohorts do not report zero cost", () => {
  for (const patch of [{input: -1}, {input: 1e9 + 1}, {output: 0.5}, {output: NaN},
    {cached: 1001}, {reasoning: 101}, {cached: null}, {input: undefined}]) {
    assert.equal(estimate({...call, usage: {...usage, ...patch}}, [rate]), null);
  }
  for (const runs of [[], [{...run, spans: []}], [run], [{...run, spans: [{...call, usage: undefined}]}]]) {
    const m = summarize(runs);
    assert.deepEqual([m.costUsd, m.coverage, m.perSuccessUsd], [null, "unknown", null]);
  }
});

test("coverage explains each unpriced call; missing splits aren't counted as reported zeroes", () => {
  const m = summarize([{...run, spans: [
    call, {...call, id: "2", usage: undefined}, {...call, id: "3", provider: "unpriced"},
    {...call, id: "4", usage: {input: 10, output: 1}}, {...call, id: "5", usage: {input: 0, output: 0, cached: 0}}
  ]}], [rate]);
  assert.deepEqual([m.modelCalls, m.metered, m.missingRate, m.missingCache, m.priced], [5, 4, 1, 1, 2]);
  assert.deepEqual([m.input, m.output, m.cached, m.reasoning], [2010, 201, 800, 160]);
  assert.deepEqual([m.cacheReports, m.reasoningReports], [3, 2]);
  assert.deepEqual([m.costUsd, m.coverage, m.perSuccessUsd], [0.002, "partial", null]);
  assert.deepEqual(m.models.map(row => [row.provider, row.costUsd, row.coverage]),
    [["local", 0.002, "partial"], ["unpriced", null, "unknown"]]);
});

test("all attempts contribute to spend but only successful business runs count in denominator", () => {
  const failure = {...run, status: "error", spans: [{...call, status: "error"}]};
  const cancel = {...run, status: "canceled", spans: [{...call, status: "canceled"}]};
  const m = summarize([run, run, failure, cancel], [rate]);
  assert.deepEqual([m.runs, m.ok, m.error, m.canceled, m.unknown, m.modelErrors], [4, 2, 1, 1, 0, 1]);
  assert.deepEqual([m.costUsd, m.perSuccessUsd, m.coverage], [0.008, 0.004, "full"]);
  assert.equal(summarize([failure, cancel], [rate]).perSuccessUsd, null);
  assert.equal(summarize([run, {...run, status: "unknown"}], [rate]).perSuccessUsd, null);
  const incomplete = summarize([{...run, dropped: 1}], [rate]);
  assert.deepEqual([incomplete.dropped, incomplete.coverage, incomplete.costUsd, incomplete.perSuccessUsd],
    [1, "partial", 0.002, null]);
});

test("one stage per call, out-of-order parents, no cross-run links or private payloads", () => {
  const step = {id: "step", kind: "step", name: "review", durationMs: 12};
  const tool = {...step, kind: "tool", id: "tool", parentId: step.id};
  const first = {...run, spans: [
    {...call, parentId: tool.id, prompt: "SECRET"}, {...call, id: "2", parentId: step.id}, tool, step
  ]};
  const second = {...run, spans: [{...call, provider: "other", requestId: "SECRET"}]};
  const m = summarize([first, second], [rate, {...rate, provider: "other", output: 14}]);
  assert.deepEqual([m.toolCalls, m.durationMs, m.costUsd], [1, 24, 0.007]);
  assert.deepEqual(m.stages.map(row => [row.kind, row.name, row.costUsd]),
    [["model", "ask", 0.003], ["tool", "review", 0.002], ["step", "review", 0.002]]);
  assert.deepEqual(m.models.map(row => [row.provider, row.modelCalls]), [["local", 2], ["other", 1]]);
  assert.doesNotMatch(JSON.stringify(m), /SECRET/);
});

test("fixed point prices survive tiny per-call costs and large accumulated totals", () => {
  const single = {...call, usage: {input: 1, output: 0, cached: 0}};
  const tiny = {...rate, input: 0.000001};
  assert.equal(estimate(single, [tiny]), 1e-12);
  const many = Array(10_000).fill({...run, spans: [single]});
  assert.equal(summarize(many, [tiny]).costUsd, 1e-8);
  const large = {...call, usage: {input: 1e9, cached: 0, output: 1e9}};
  const max = {...rate, input: 1e6, output: 1e6};
  assert.equal(estimate(large, [max]), 2e9);
  assert.equal(estimate(single, [{...rate, input: 1.000001}]), 0.000001000001);
});
