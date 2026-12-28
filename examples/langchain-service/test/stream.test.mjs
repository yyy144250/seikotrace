import { Readable } from "node:stream";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import test from "node:test";
import { createTracer } from "seikotrace";

for (const key of Object.keys(process.env)) {
  if (/^(LANGCHAIN|LANGSMITH|OPENAI|AZURE_OPENAI)_/.test(key)) delete process.env[key];
}

const { BaseChatModel } = await import("@langchain/core/language_models/chat_models");
const { convertOpenAICompletionsStream } = await import("@langchain/core/language_models/openai_completions_stream");
const { AIMessage, AIMessageChunk, HumanMessage, ToolMessage } = await import("@langchain/core/messages");
const { ChatGenerationChunk } = await import("@langchain/core/outputs");
const { tool } = await import("@langchain/core/tools");
const { z } = await import("zod");

const model = {provider: "openai", model: "fixture-mini"};
const call = {type: "tool_call", id: "private-call", name: "lookup", args: {key: "private-input"}};
const text = "中文 private-tool-result";
const usage = {
  prompt_tokens: 100, completion_tokens: 10, total_tokens: 110,
  prompt_tokens_details: {cached_tokens: 40}, completion_tokens_details: {reasoning_tokens: 3},
};

// Local fixture only. LangChain's public OpenAI converter handles the stream's
// content and usage. BaseChatModel invokes callbacks and aggregates the chunks.
class LocalChat extends BaseChatModel {
  constructor(url, send) {
    super({});
    this.url = url;
    this.send = send;
  }

  _llmType() { return model.model; }

  async *_streamResponseChunks(messages) {
    const body = {
      model: model.model, stream: true, stream_options: {include_usage: true},
      messages: messages.map(message => {
        if (ToolMessage.isInstance(message)) {
          return {role: "tool", tool_call_id: message.tool_call_id, content: message.content};
        }
        if (AIMessage.isInstance(message)) {
          return {role: "assistant", content: "", tool_calls: message.tool_calls.map(({id, name, args}) => ({
            id, type: "function", function: {name, arguments: JSON.stringify(args)},
          }))};
        }
        return {role: "user", content: message.content};
      }),
    };
    const response = await this.send(this.url, {
      method: "POST", body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(5000),
      headers: {"content-type": "application/json", authorization: "Bearer private-fake"},
    });
    assert.equal(response.status, 200);
    async function* chunks() {
      for await (const line of createInterface({input: Readable.fromWeb(response.body), crlfDelay: Infinity})) {
        if (line === "data: [DONE]") return;
        if (line.startsWith("data: ")) yield JSON.parse(line.slice(6));
      }
    }
    for await (const part of convertOpenAICompletionsStream(chunks())) {
      if (part.event === "content-block-delta" && part.delta.type === "text-delta") {
        const text = part.delta.text;
        yield new ChatGenerationChunk({text, message: new AIMessageChunk({content: text})});
      }
      if (part.event === "message-finish") {
        yield new ChatGenerationChunk({text: "", message: new AIMessageChunk({
          content: "", usage_metadata: part.usage, response_metadata: part.responseMetadata,
        })});
      }
    }
  }
}

test("real LangChain tool, OpenAI stream conversion and SDK callbacks agree with the loopback receiver", async t => {
  const received = [];
  const server = createServer(async (req, res) => {
    let data = "";
    req.setEncoding("utf8");
    for await (const chunk of req) data += chunk;
    received.push({method: req.method, path: req.url, data});
    res.writeHead(200, {"content-type": "text/event-stream"});
    for (const part of [
      {choices: [{index: 0, delta: {role: "assistant", content: "private-"}}]},
      {choices: [{index: 0, delta: {content: "response"}, finish_reason: "stop"}]},
      {choices: [], usage},
    ]) {
      res.write("data: " + JSON.stringify({id: "private-response-id", model: model.model, ...part}) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = "http://127.0.0.1:" + server.address().port + "/v1/chat/completions";
  const tracer = createTracer({app: "demo", rates: [{...model, input: 2, cached: 1, output: 4}]});
  const lookup = tool(() => text, {
    name: call.name, description: "Read local data.", schema: z.object({key: z.string()}),
  });

  const {value, report} = await tracer.run("diagnose", async run => {
    const options = {callbacks: [run.langchain(model)]};
    const result = await lookup.invoke(call, options);
    assert.ok(ToolMessage.isInstance(result));
    const chat = new LocalChat(url, run.fetch(fetch));
    const stream = await chat.stream([
      new HumanMessage("private-prompt"),
      new AIMessage({content: "", tool_calls: [call]}),
      result,
    ], options);
    let answer = "";
    for await (const chunk of stream) answer += chunk.text;
    run.setStatus("ok");
    return answer;
  });

  assert.equal(value, "private-response");
  assert.equal(received.length, 1);
  assert.equal(received[0].method, "POST");
  assert.equal(received[0].path, "/v1/chat/completions");
  const request = JSON.parse(received[0].data);
  assert.deepEqual(request.messages.at(-1), {role: "tool", tool_call_id: call.id, content: text});
  assert.equal(request.stream_options.include_usage, true);
  const bytes = Buffer.byteLength(text);
  const [source, ...more] = report.flow.sources;
  assert.equal(more.length, 0);
  assert.equal(source.name, call.name);
  assert.equal(source.bytes, bytes);
  assert.equal(source.sentBytes, bytes);
  assert.equal(source.preparedBytes, bytes);
  assert.equal(report.flow.dropped, 0);
  assert.equal(report.run.dropped ?? 0, 0);
  const span = report.run.spans.find(s => s.kind === "model");
  assert.deepEqual(report.flow.events, [
    {stage: "prepared", toolIds: [source.toolId], modelId: span.id, unknown: 0},
    {stage: "sent", toolIds: [source.toolId], httpStatus: 200, requestIndex: 1, unknown: 0},
  ]);
  assert.deepEqual(span.usage, {input: 100, output: 10, cached: 40, reasoning: 3});
  assert.equal(report.metrics.modelCalls, 1);
  assert.equal(report.metrics.toolCalls, 1);
  assert.equal(report.metrics.costUsd, 0.0002);
  assert.doesNotMatch(JSON.stringify(report), /private-|中文/);
});

test("local LangChain caching reuses a reply without rebilling the provider's cached tokens", async () => {
  const tracer = createTracer({app: "demo", rates: [{...model, input: 2, cached: 1, output: 4}]});
  let calls = 0;
  class CachedChat extends BaseChatModel {
    _llmType() { return model.model; }
    async _generate() {
      calls++;
      const message = new AIMessage({
        content:"reply",
        usage_metadata:{input_tokens:100, output_tokens:10, total_tokens:110, input_token_details:{cache_read:40}},
        response_metadata:{usage}
      });
      return {generations:[{text:"reply", message}]};
    }
  }
  const chat = new CachedChat({cache:true});
  const {report} = await tracer.run("cached", async run=>{
    const options = {callbacks:[run.langchain(model)]};
    await chat.invoke("same", options);
    await chat.invoke("same", options);
    run.setStatus("ok");
  });
  assert.equal(calls,1);
  assert.equal(report.flow.localHits,1);
  assert.equal(report.metrics.modelCalls,2);
  assert.equal(report.metrics.cached,40);
  assert.equal(report.metrics.coverage,"full");
  assert.equal(report.metrics.costUsd,0.0002);
});
