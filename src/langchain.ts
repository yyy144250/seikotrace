import { counters, failure, validKey, validName } from "./wire.js";
import type { Model, Status, Usage } from "./wire.js";

export interface LangChainOptions {
  provider: string;
  model: string;
}

export interface LangChainSink {
  start(kind: "tool" | "model" | "step", name: string, parent?: string, model?: Model): string | undefined;
  end(id: string, status: Status, usage?: Usage): void;
  drop(): void;
  observeTool(id: string, input: string): void;
  observeToolOutput(id: string, bytes: number): void;
  toolResult(id: string, ref: string, text: string): void;
  prepared(id: string, items: readonly {ref: string; text: string}[], unknown: number): void;
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

// Undefined means absent. Null means an invalid or contradictory report and
// must survive subsequent merges, even when another alias supplies a number.
interface Report {
  input: number;
  output: number;
  cached?: number | null;
  reasoning?: number | null;
}

function split(total: number, ...values: unknown[]) {
  let value: number | undefined;
  for (const n of values) {
    if (n === undefined) continue;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > total) return null;
    if (value !== undefined && n !== value) return null;
    value = n;
  }
  return value;
}

function combine(...sources: (Report | undefined)[]): Report | undefined {
  const base = sources.find(s => s !== undefined);
  if (!base) return;
  const matching = sources.filter(s => s?.input === base.input && s.output === base.output);
  return {
    input: base.input, output: base.output,
    cached: split(base.input, ...matching.map(s => s?.cached)),
    reasoning: split(base.output, ...matching.map(s => s?.reasoning)),
  };
}

function readCounts(value: unknown): Report | undefined {
  const data = fields(value);
  // Match complete pairs only. A total alone does not establish either price tier.
  for (const [input, output] of [
    [data.input_tokens, data.output_tokens], [data.prompt_tokens, data.completion_tokens],
    [data.inputTokens, data.outputTokens], [data.promptTokens, data.completionTokens],
  ]) {
    if (typeof input !== "number" || typeof output !== "number" || !counters({input, output})) continue;
    const cached = split(input, fields(data.input_token_details).cache_read,
      fields(data.input_tokens_details).cached_tokens, fields(data.prompt_tokens_details).cached_tokens,
      fields(data.promptTokensDetails).cachedTokens, data.prompt_cache_hit_tokens, data.cachedTokens);
    const reasoning = split(output, fields(data.output_token_details).reasoning,
      fields(data.output_tokens_details).reasoning_tokens, fields(data.completion_tokens_details).reasoning_tokens,
      fields(data.completionTokensDetails).reasoningTokens, data.reasoningTokens);
    return {input, output, cached, reasoning};
  }
}

function readMetadata(value: unknown) {
  const data = fields(value);
  return combine(readCounts(data.usage_metadata), readCounts(data.tokenUsage),
    readCounts(data.token_usage), readCounts(data.usage), readCounts(data));
}

function reportOf(result: unknown): Report | undefined {
  const {generations, llmOutput} = fields(result);
  // BaseLLM._flattenLLMResult clears tokenUsage after the first prompt, but
  // other aliases of the original aggregate can still be present on the copy.
  const marker = fields(llmOutput).tokenUsage;
  if (marker && typeof marker === "object" && !Object.keys(marker).length) return;
  const aggregate = combine(readMetadata(llmOutput), readMetadata(result), readMetadata(fields(result).response_metadata));
  if (!Array.isArray(generations) || !generations.length) return aggregate;
  const total: Report = {input: 0, output: 0, cached: 0, reasoning: 0};
  for (const choices of generations) {
    // Outer rows represent prompts. Alternatives within one row commonly repeat
    // the same provider counters. Use one source per row, never charge all of them.
    if (!Array.isArray(choices)) return aggregate;
    let row: Report | undefined;
    for (const choice of choices) {
      const message = fields(fields(choice).message);
      row = combine(row, readCounts(message.usage_metadata), readMetadata(message.response_metadata));
    }
    if (!row) return aggregate;
    if (generations.length === 1) return combine(row, aggregate);
    total.input += row.input;
    total.output += row.output;
    // A partial cache split would incorrectly price the missing rows as uncached.
    total.cached = sumSplit(total.cached, row.cached, row.input);
    total.reasoning = sumSplit(total.reasoning, row.reasoning, row.output);
  }
  return combine(aggregate, total);
}

function sumSplit(sum: Report["cached"], part: Report["cached"], count: number) {
  if (sum === null || part === null) return null;
  if (sum === undefined || (part === undefined && count > 0)) return;
  return sum + (part ?? 0);
}

function usageOf(result: unknown): Usage | undefined {
  const report = reportOf(result);
  if (!report) return;
  const {input, output, cached, reasoning} = report;
  return counters({input, output, cached: cached ?? undefined, reasoning: reasoning ?? undefined});
}

function modelOf(options: LangChainOptions, metadata: unknown, extra: unknown): Model {
  const {ls_model_name, ls_provider} = fields(metadata);
  const params = fields(fields(extra).invocation_params);
  const model = [ls_model_name, params.model, params.model_name].find(
    (name): name is string => typeof name === "string" && validName(name));
  // BaseChatModel defaults ls_provider to the class name, even for local models.
  const provider = typeof ls_model_name === "string" && validName(ls_model_name)
    && typeof ls_provider === "string" && validKey(ls_provider) ? ls_provider : options.provider;
  return {provider, model: model ?? options.model};
}

// Only plain text reaches the attribution sink. Ignore artifacts, metadata
// and partial text in mixed media blocks, even if they contain a text field.
function plainText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return;
  let text = "";
  for (const block of content) {
    if (typeof block === "string") {
      text += block;
      continue;
    }
    const item = fields(block);
    if ((item.type !== undefined && item.type !== "text") || typeof item.text !== "string") return;
    text += item.text;
  }
  return text;
}

function isTool(message: Record<string, unknown>) {
  const type = message.type ?? message.role;
  if (type !== undefined) return type === "tool";
  if (typeof message.getType === "function") return message.getType() === "tool";
  if (typeof message._getType === "function") return message._getType() === "tool";
  return "tool_call_id" in message;
}

function toolRef(message: Record<string, unknown>) {
  if (message.status !== undefined && message.status !== "success") return;
  const ref = message.tool_call_id;
  if (typeof ref === "string" && ref.trim().length > 0) return ref;
}

function prepared(sink: LangChainSink, id: string, messages: unknown) {
  const items: {ref: string; text: string}[] = [];
  let unknown = 0;
  if (!Array.isArray(messages)) return sink.prepared(id, [], 1);
  for (const row of messages) {
    if (!Array.isArray(row)) {
      unknown++;
      continue;
    }
    for (const value of row) {
      const message = fields(value);
      if (!isTool(message)) continue;
      const ref = toolRef(message);
      const text = plainText(message.content);
      if (ref === undefined || text === undefined) unknown++;
      else items.push({ref, text});
    }
  }
  sink.prepared(id, items, unknown);
}

// A fresh callback object belongs to one run. LangChain wraps plain methods
// using BaseCallbackHandler.fromMethods; awaitHandlers keeps events inside it.
export function langchain(sink: LangChainSink, options: LangChainOptions) {
  const active = new Map<string, string>();

  function guard(job: () => void) {
    try { job(); } catch { sink.drop(); }
  }

  function start(kind: "step" | "tool" | "model", name: string, runId: string, parent?: string, model?: Model) {
    if (!runId || active.has(runId) || active.size >= 256) {
      sink.drop();
      return;
    }
    const id = sink.start(kind, name, parent ? active.get(parent) : undefined, model);
    if (id) active.set(runId, id);
    return id;
  }

  function modelStart(chat: boolean) {
    return (_llm: unknown, input: unknown, runId: string, parent?: string,
        extra?: unknown, _tags?: unknown, metadata?: unknown) => {
      guard(() => {
        const id = start("model", "langchain.model", runId, parent, modelOf(options, metadata, extra));
        if (id && chat) prepared(sink, id, input);
      });
    };
  }

  function finish(runId: string, job: (id: string) => void) {
    const id = active.get(runId);
    if (!id) return;
    active.delete(runId);
    guard(() => job(id));
  }

  function failed(error: unknown, runId: string) {
    finish(runId, id => sink.end(id, failure(error)));
  }

  return {
    awaitHandlers: true,
    handleChatModelStart: modelStart(true),
    handleLLMStart: modelStart(false),
    handleLLMEnd(result: unknown, runId: string) {
      finish(runId, id => sink.end(id, "ok", usageOf(result)));
    },
    handleLLMError: failed,
    // @langchain/core 1.5 passes parentRunId fourth at runtime (eighth in its declarations).
    handleChainStart(_chain: unknown, _input: unknown, runId: string, parent?: string,
        _tags?: unknown, _metadata?: unknown, _type?: string, runName?: string) {
      const name = runName && ["LangGraph", "model_request", "tools"].includes(runName) ? runName : "langchain.chain";
      guard(() => start("step", name, runId, parent && active.has(parent) ? parent : runName));
    },
    handleChainEnd(_output: unknown, runId: string) {
      finish(runId, id => sink.end(id, "ok"));
    },
    handleChainError: failed,
    handleToolStart(tool: unknown, input: string, runId: string, parent?: string,
        _tags?: unknown, _metadata?: unknown, runName?: string) {
      guard(() => {
        const name = fields(tool).name ?? fields(fields(tool).kwargs).name ?? runName;
        const named = typeof name === "string" && validKey(name);
        const id = start("tool", named ? name : "langchain.tool", runId, parent);
        if (id && named && typeof input === "string") sink.observeTool(id, input);
      });
    },
    handleToolEnd(output: unknown, runId: string) {
      finish(runId, id => {
        const message = fields(output);
        const status = message.status;
        const text = plainText(typeof output === "string" ? output : message.content);
        if (text !== undefined) {
          sink.observeToolOutput(id, Buffer.byteLength(text));
          const ref = toolRef(message);
          if (ref !== undefined && isTool(message)) sink.toolResult(id, ref, text);
        }
        sink.end(id, status === "error" ? "error" : status === "canceled" || status === "cancelled" ? "canceled" : "ok");
      });
    },
    handleToolError: failed,
  };
}
