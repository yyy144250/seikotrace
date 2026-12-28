import { plainText } from "./content.js";
import type { ContextFlow, ToolContent } from "./flow.js";

const MAX_BODY = 4 * 1024 * 1024;

// Observe only JSON bodies already serialized by the caller. Never clone a
// Request, touch a stream, or inspect headers, query parameters or responses.
function inspect(flow: ContextFlow, chat: boolean, init?: RequestInit) {
  const body = init?.body;
  if (typeof body !== "string" || body.length > MAX_BODY || Buffer.byteLength(body) > MAX_BODY) {
    flow.drop();
    return;
  }
  const payload = JSON.parse(body);
  const entries = chat ? payload.messages : payload.input;
  if (!Array.isArray(entries) && !(typeof entries === "string" && !chat)) {
    flow.drop();
    return;
  }
  const items: ToolContent[] = [];
  let unknown = 0;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (chat ? entry?.role !== "tool" : entry?.type !== "function_call_output") continue;
      const ref = chat ? entry.tool_call_id : entry.call_id;
      const text = plainText(chat ? entry.content : entry.output);
      if (typeof ref === "string" && text !== undefined) items.push({ref,text});
      else unknown++;
    }
  }
  return flow.begin("sent", items, unknown);
}

export function observeFetch(base: typeof fetch, flow: ContextFlow): typeof fetch {
  return async (input, init) => {
    let complete: ReturnType<typeof inspect>;
    let returned: ReturnType<ContextFlow["dispatch"]>;
    try {
      const url = typeof input === "string" || input instanceof URL ? input : input.url;
      const path = new URL(url).pathname.replace(/\/$/, "");
      const chat = path.endsWith("/chat/completions");
      const method = init?.method ?? (input instanceof Request ? input.method : init?.body ? "POST" : "GET");
      if (method.toUpperCase() === "POST" && (chat || path.endsWith("/responses"))) {
        // Count attempts even when the body is opaque or a later retry succeeds.
        returned = flow.dispatch();
        complete = inspect(flow, chat, init);
      }
    } catch { flow.drop(); }
    try {
      const response = await base(input, init);
      returned?.(response.status);
      complete?.(response.status);
      return response;
    } catch (error) {
      // A thrown transport error doesn't establish whether the upstream got a body.
      complete?.();
      throw error;
    }
  };
}
