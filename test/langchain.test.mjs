import assert from "node:assert/strict";
import test from "node:test";
import { langchain } from "../dist/langchain.js";

const defaults = {provider: "openai", model: "demo-mini"};

function setup() {
  const spans = [];
  const sink = {
    dropped: 0,
    observed: 0,
    start(kind, name, parent, model) {
      const id = String(spans.length);
      spans.push({kind, name, parent, model, id});
      return id;
    },
    end(id, status, usage) {
      Object.assign(spans[id], {status, usage});
    },
    drop() { this.dropped++; },
    observeTool(_id, _input) { this.observed++; },
    observeToolOutput(id, bytes) { spans[id].bytes = bytes; },
    toolResult() {},
    prepared() {},
  };
  return {spans, sink, handler: langchain(sink, defaults)};
}

function usage(result) {
  const {spans, handler} = setup();
  handler.handleLLMStart({}, [], "model");
  handler.handleLLMEnd(result, "model");
  assert.equal(spans[0].status, "ok");
  return spans[0].usage;
}

function generation(input, output, extra) {
  return {message: {usage_metadata: {input_tokens: input, output_tokens: output, ...extra}}};
}

test("LangChain runtime parent order, concurrent children and isolated runs", async () => {
  const {spans, handler, sink} = setup();
  const other = setup();
  assert.equal(handler.awaitHandlers, true);
  handler.handleChainStart({}, {}, "private-root", undefined, [], {}, undefined, "LangGraph");
  handler.handleChainStart({}, {}, "private-inner", "private-root", [], {}, undefined, "private-name");
  handler.handleChatModelStart({}, [["private-message"]], "private-model", "private-inner", {}, [], {
    ls_model_name: "actual-model", ls_provider: "actual-provider", tags: ["private-tag"],
  });
  handler.handleToolStart({}, "private-input", "private-call", "private-root", [], {}, "read_document");
  other.handler.handleLLMStart({}, [], "private-model", undefined, {}, [], {ls_provider: "FakeChatModel"});
  await Promise.all([
    Promise.resolve().then(() => handler.handleLLMEnd({text: "private-output"}, "private-model")),
    other.handler.handleLLMError(new Error("private-error"), "private-model"),
    handler.handleToolEnd({content: [{text: "你好"}, "A"], tool_call_id: "private-id"}, "private-call"),
  ]);
  handler.handleLLMError(new Error("private-late"), "private-model");
  handler.handleChainEnd({}, "private-inner");
  handler.handleChainEnd({}, "private-root");
  assert.deepEqual(spans.map(x => [x.kind, x.parent, x.status]), [
    ["step", undefined, "ok"], ["step", "0", "ok"], ["model", "1", "ok"], ["tool", "0", "ok"],
  ]);
  assert.deepEqual(spans[2].model, {model: "actual-model", provider: "actual-provider"});
  assert.deepEqual(other.spans[0].model, defaults);
  assert.equal(other.spans[0].status, "error");
  assert.equal(spans[3].name, "read_document");
  assert.equal(spans[3].bytes, 7);
  assert.equal(sink.observed, 1);
  assert.equal(sink.dropped, 0);
  assert.doesNotMatch(JSON.stringify([spans, other.spans]), /private/);
});

test("usage aliases preserve cache and reasoning without counting duplicate sources", () => {
  const choice = generation(19, 7, {
    input_token_details: {cache_read: 4}, output_token_details: {reasoning: 5}, custom: "private",
  });
  const llmOutput = {tokenUsage: {promptTokens: 19, completionTokens: 7}};
  assert.deepEqual(usage({generations: [[choice, choice]], llmOutput}),
    {input: 19, output: 7, cached: 4, reasoning: 5});
  assert.deepEqual(usage({llmOutput}), {input: 19, output: 7});
  const response_metadata = {token_usage: {
    prompt_tokens: 8, completion_tokens: 3,
    prompt_tokens_details: {cached_tokens: 2}, completion_tokens_details: {reasoning_tokens: 1},
  }};
  assert.deepEqual(usage({generations: [[{message: {response_metadata}}]]}),
    {input: 8, output: 3, cached: 2, reasoning: 1});
  assert.deepEqual(usage({llmOutput: {usage: {input_tokens: 0, output_tokens: 0}}}), {input: 0, output: 0});
  for (const data of [{input_tokens: 2, completion_tokens: 1}, {total_tokens: 3},
      {inputTokens: "8", outputTokens: 2}, {promptTokens: 3, completionTokens: -1}]) {
    assert.equal(usage({llmOutput: data}), undefined);
  }
});

test("conflicting or out-of-range splits remain unknown without invalidating totals", () => {
  const message = generation(9, 2, {
    input_token_details: {cache_read: 0}, output_token_details: {reasoning: 0},
  });
  const records = {generations: [[message]], llmOutput: {usage: {
    prompt_tokens: 9, completion_tokens: 2,
    prompt_tokens_details: {cached_tokens: 3}, prompt_cache_hit_tokens: 6,
    completion_tokens_details: {reasoning_tokens: 8},
  }}};
  assert.deepEqual(usage(records), {input: 9, output: 2});
  for (const cached of [10, -1, 0.1, Infinity, "0", null, 4]) {
    records.llmOutput.usage = {
      prompt_tokens: 9, completion_tokens: 2, prompt_cache_hit_tokens: cached,
    };
    assert.deepEqual(usage(records), {input: 9, output: 2, reasoning: 0});
  }
  records.llmOutput.usage.prompt_cache_hit_tokens = 0;
  assert.deepEqual(usage(records), {input: 9, output: 2, cached: 0, reasoning: 0});
  records.llmOutput.usage.prompt_cache_hit_tokens = 5;
  records.llmOutput.usage.prompt_tokens = 10;
  assert.deepEqual(usage(records), {input: 9, output: 2, cached: 0, reasoning: 0});
});

test("batch aggregates and each row's alternatives are charged only once", () => {
  const a = generation(3, 1, {input_token_details: {cache_read: 1}});
  const b = generation(8, 4);
  const generations = [[a, a], [b]];
  const aggregate = {input_tokens: 11, output_tokens: 5};
  assert.deepEqual(usage({generations}), {input: 11, output: 5});
  assert.deepEqual(usage({generations: [[a], [generation(0, 1)]]}), {input: 3, output: 2, cached: 1});
  assert.deepEqual(usage({generations, llmOutput: {usage: aggregate}}), {input: 11, output: 5});
  assert.equal(usage({generations: [[a], [{}]]}), undefined);
  // BaseLLM._flattenLLMResult deliberately empties tokenUsage on subsequent callbacks.
  assert.equal(usage({generations: [[b]], llmOutput: {tokenUsage: {}, usage: aggregate}}), undefined);
});

test("tool messages can report failure even when the agent handles it", () => {
  const {spans, handler} = setup();
  for (const id of ["1", "2", "3"]) handler.handleToolStart({name: "lookup"}, "input", id);
  handler.handleToolEnd({status: "error", content: "private-result"}, "1");
  handler.handleToolError(new DOMException("private-cancel", "AbortError"), "2");
  handler.handleToolError(new Error("private-failure"), "3");
  assert.deepEqual(spans.map(x => x.status), ["error", "canceled", "error"]);
  assert.doesNotMatch(JSON.stringify(spans), /private/);
});

test("malformed telemetry cannot interrupt the caller and active IDs are bounded", () => {
  const {spans, handler, sink} = setup();
  handler.handleLLMStart({}, [], "bad");
  handler.handleLLMEnd({get generations() { throw new Error("private"); }}, "bad");
  for (let i = 0; i < 257; i++) handler.handleLLMStart({}, [], String(i));
  assert.equal(sink.dropped, 2);
  assert.equal(spans.length, 257);
  handler.handleLLMEnd({}, "0");
  handler.handleLLMStart({}, [], "next");
  assert.equal(spans.length, 258);
});

test("default class name is not the provider even with invocation parameters", () => {
  const {spans, handler} = setup();
  handler.handleChatModelStart({}, [[]], "fake", undefined,
    {invocation_params: {model: "other-mini"}}, [], {ls_provider: "FakeChatModel"});
  assert.deepEqual(spans[0].model, {model: "other-mini", provider: defaults.provider});
});

test("successful results and prepared history use exact IDs and text, including empty content", () => {
  const {spans, handler, sink} = setup();
  const results = [], history = [];
  sink.toolResult = (...args) => results.push(args);
  sink.prepared = (...args) => history.push(args);
  const a = {
    type: "tool", tool_call_id: "private-A", status: "success",
    content: [{type: "text", text: "你好"}, "B"], artifact: "private-artifact",
  };
  const b = {getType: () => "tool", tool_call_id: "private-B", content: ""};
  handler.handleChatModelStart({}, [[]], "first");
  handler.handleLLMEnd({}, "first");
  handler.handleToolStart({name: "lookup"}, "{}", "a");
  handler.handleToolStart({name: "lookup"}, "{}", "b");
  handler.handleToolEnd(b, "b");
  handler.handleToolEnd(a, "a");
  handler.handleToolEnd(a, "a");
  handler.handleChatModelStart({}, [[a, b], [{...a, content: "changed"}]], "second");
  handler.handleLLMStart({}, ["private-A"], "plain");
  assert.deepEqual(results, [["2", "private-B", ""], ["1", "private-A", "你好B"]]);
  assert.equal(spans[1].bytes, 7);
  assert.equal(spans[2].bytes, 0);
  assert.deepEqual(history, [
    ["0", [], 0],
    ["3", [
      {ref: "private-A", text: "你好B"},
      {ref: "private-B", text: ""},
      {ref: "private-A", text: "changed"},
    ], 0],
  ]);
  assert.doesNotMatch(JSON.stringify([handler, spans]), /private|你好|changed/);
});

test("never infer references from equal text, message IDs, errors, artifacts or mixed media", () => {
  const {spans, handler, sink} = setup();
  const results = [], history = [];
  sink.toolResult = (...args) => results.push(args);
  sink.prepared = (...args) => history.push(args);
  const tool = {type: "tool", content: "private", id: "message-id", name: "lookup"};
  const invalid = [
    tool, {...tool, tool_call_id: "   "}, {...tool, tool_call_id: 12},
    {...tool, tool_call_id: "failed", status: "error"},
    {...tool, tool_call_id: "canceled", status: "cancelled"},
    {...tool, tool_call_id: "media", content: [
      {type: "text", text: "private"}, {type: "image", text: "private"},
    ]},
    {...tool, tool_call_id: "raw", content: undefined, artifact: "private"},
  ];
  for (const [index, message] of invalid.entries()) {
    handler.handleToolStart({name: "lookup"}, "{}", String(index));
    handler.handleToolEnd(message, String(index));
  }
  handler.handleChatModelStart({}, [[
    ...invalid, {...tool, type: "human", tool_call_id: "ignored"}, {type: "ai", tool_calls: [tool]},
  ]], "m");
  assert.deepEqual(results, []);
  assert.deepEqual(history, [[String(invalid.length), [], invalid.length]]);
  assert.equal(spans[0].bytes, 7);
  assert.equal(spans[3].status, "error");
  assert.equal(spans[4].status, "canceled");
  assert.equal(spans[5].bytes, undefined);
  assert.equal(spans[6].bytes, undefined);
  assert.equal(sink.dropped, 0);
});

test("split conflicts survive merges between alternatives and batch summaries", () => {
  const a = generation(9, 2, {input_token_details: {cache_read: 1}});
  const b = generation(9, 2, {input_token_details: {cache_read: 3}});
  const aggregate = {input_tokens: 18, output_tokens: 4, cachedTokens: 2};
  assert.deepEqual(usage({generations: [[a, b], [a]], llmOutput: aggregate}), {input: 18, output: 4});
  assert.deepEqual(usage({generations: [[a, a], [a]], llmOutput: aggregate}),
    {input: 18, output: 4, cached: 2});
});

test("public handler connects a successful tool to the next chat model and nothing else", async () => {
  const {createTracer} = await import("../dist/index.js");
  const tracer = createTracer({app:"test"});
  const {report} = await tracer.run("review", run => {
    const cb = run.langchain(defaults);
    const msg = {type:"tool",tool_call_id:"secret-id",content:"secret-payload"};
    cb.handleToolStart({name:"read_doc"},"secret-args","tool-1");
    cb.handleToolEnd(msg,"tool-1");
    cb.handleChatModelStart({},[[msg]],"model-1");
    cb.handleLLMEnd({llmOutput:{tokenUsage:{promptTokens:101,completionTokens:2}}},"model-1");
  });
  const [src] = report.flow.sources;
  assert.equal(src.name,"read_doc");
  assert.equal(src.preparedCopies,1);
  assert.equal(src.sentCopies,0);
  assert.equal(report.metrics.input,101);
  assert.equal(report.metrics.unknown,1);
  assert.ok(!JSON.stringify(report).includes("secret"));
});
