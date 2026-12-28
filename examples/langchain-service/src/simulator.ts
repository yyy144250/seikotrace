import { largest, type Dependency } from "./bundle.ts";
import { listen, send } from "./http.ts";

export interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }[];
}

function call(name: string, args: object): ChatMessage {
  return {
    role: "assistant", content: "",
    tool_calls: [{
      id: "call_" + name, type: "function",
      function: { name, arguments: JSON.stringify(args) },
    }],
  };
}

function answer(data: object): ChatMessage {
  return { role: "assistant", content: JSON.stringify(data) };
}

// No access to mode, scenario or build artifacts. Only read the received messages.
function decide(first: ChatMessage, results: Map<string, string>) {
  const { build } = JSON.parse(first.content);
  const report = results.get("read_bundle");
  if (!report) return call("read_bundle", { build });
  const budget = results.get("read_budget");
  if (!budget) return call("read_budget", { build });

  const { modules } = JSON.parse(report) as { modules: Dependency[] };
  const row = largest(modules);
  const { limitBytes } = JSON.parse(budget);
  const details = results.get("read_importers");
  if (row.lookup && !details) return call("read_importers", { build, dependency: row.name });
  const path = details ? JSON.parse(details).path : row.path;
  if (path?.[0] !== "app" || path.at(-1) !== row.name || !(row.growthBytes > limitBytes)) {
    return answer({ status: "insufficient_evidence" });
  }
  return answer({
    status: "diagnosed", dependency: row.name, path,
    growthBytes: row.growthBytes, excessBytes: row.growthBytes - limitBytes,
  });
}

export interface Receipt {
  tools: { name: string; bytes: number }[];
  input: number;
  output: number;
}

function units(value: unknown) {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 4);
}

function completion(messages: ChatMessage[], receipts: Receipt[]) {
  const calls = new Map<string, string>();
  const results = new Map<string, string>();
  const tools: Receipt["tools"] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.tool_calls ?? []) calls.set(call.id, call.function.name);
    }
    if (message.role === "tool") {
      const name = calls.get(message.tool_call_id ?? "");
      if (!name || !["read_bundle", "read_budget", "read_importers"].includes(name)) {
        throw new Error("Unmatched tool response");
      }
      results.set(name, message.content);
      tools.push({ name, bytes: Buffer.byteLength(message.content) });
    }
  }
  const message = decide(messages[0], results);
  const input = units(messages), output = units(message);
  receipts.push({ tools, input, output });
  return {
    choices: [{ message }],
    usage: {
      prompt_tokens: input, completion_tokens: output, total_tokens: input + output,
      prompt_tokens_details: { cached_tokens: 0 },
    },
  };
}

export type Completion = ReturnType<typeof completion>;

export async function startSimulator() {
  const receipts: Receipt[] = [];
  const server = await listen("/v1/chat/completions", 256 * 1024, async (body, res) => {
    const { messages } = body as { messages: ChatMessage[] };
    send(res, 200, completion(messages, receipts));
  });
  return { ...server, receipts };
}
