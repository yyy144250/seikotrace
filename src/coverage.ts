import type { Flow } from "./flow.js";

export function transportGap(flow: Flow, modelCalls: number, modelErrors: number) {
  const t = flow.transport;
  return !!t && (t.attempts !== t.returned || t.errors > modelErrors ||
    t.attempts !== modelCalls - (flow.localHits ?? 0));
}
