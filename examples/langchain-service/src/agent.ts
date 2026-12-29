import "./local.ts";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { createAgent } from "langchain";
import { bundleTools, type DiagnosisRequest } from "./bundle.ts";
import type { ChatMessage, Completion } from "./simulator.ts";

export const model = { provider: "openai", model: "demo-mini" };

function chatMessage(message: BaseMessage): ChatMessage {
  const content = String(message.content);
  if (ToolMessage.isInstance(message)) {
    return { role: "tool", tool_call_id: message.tool_call_id, content };
  }
  if (AIMessage.isInstance(message)) {
    return {
      role: "assistant", content,
      tool_calls: message.tool_calls?.map(call => ({
        id: call.id!, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    };
  }
  return { role: "user", content };
}

class LocalChatModel extends BaseChatModel {
  private readonly url: string;
  private readonly send: typeof fetch;

  constructor(url: string, send: typeof fetch) {
    super({ disableStreaming: true });
    this.url = url;
    this.send = send;
  }

  _llmType() { return model.model; }
  getLsParams() {
    return { ls_model_type: "chat" as const, ls_provider: model.provider, ls_model_name: model.model };
  }

  // The local simulator already knows the three tool schemas. LangChain executes them.
  bindTools() { return this; }

  async _generate(messages: BaseMessage[]): Promise<ChatResult> { // @seikotrace step:model_request
    const response = await this.send(this.url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: model.model, messages: messages.map(chatMessage) }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Local model request failed");
    const { choices, usage } = await response.json() as Completion;
    const reply = choices[0].message;
    const message = new AIMessage({
      content: reply.content,
      tool_calls: reply.tool_calls?.map(call => ({
        id: call.id, type: "tool_call" as const,
        name: call.function.name, args: JSON.parse(call.function.arguments),
      })),
      usage_metadata: {
        input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens,
        total_tokens: usage.total_tokens,
        input_token_details: { cache_read: usage.prompt_tokens_details.cached_tokens },
      },
    });
    return { generations: [{ text: message.text, message }] };
  }
}

export function makeAgent(request: DiagnosisRequest, url: string, send: typeof fetch) {
  return createAgent({ model: new LocalChatModel(url, send), tools: bundleTools(request) });
}

export function agentInput() {
  const content = JSON.stringify({ task: "fixture-private-prompt", build: "fixture-private-build" });
  return { messages: [{ role: "user" as const, content }] };
}
