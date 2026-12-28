import { transportGap } from "./coverage.js";
import { REVIEW_BYTES } from "./patterns.js";
import type { Metrics } from "./cost.js";
import type { Flow } from "./flow.js";
import type { Run } from "./wire.js";

export interface Insight {
  code: "missing_usage" | "missing_cache" | "missing_rate" | "missing_outcome" | "business_failure"
    | "incomplete_trace" | "unmatched_context" | "unverified_transport" | "repeated_context"
    | "repeated_tool" | "duplicate_in_request" | "failed_tool" | "transport_gap";
  message: string;
  spanIds: string[];
  /** Observed volume only. This is not a savings estimate. */
  bytes?: number;
}

export function insights(run: Run, metrics: Metrics, flow: Flow): Insight[] {
  const result: Insight[] = [];
  function add(code: Insight["code"], message: string, spanIds: string[] = [], bytes?: number) {
    const item: Insight = {code,message,spanIds};
    if (bytes !== undefined) item.bytes = bytes;
    result.push(item);
  }

  if (run.status === "unknown") add("missing_outcome","应用没有标记业务结果。请用业务断言标记成功或失败。");
  if (run.status === "error") add("business_failure","这次业务未成功，已发生的模型开销仍计入总成本。先检查失败步骤。");
  if (metrics.dropped) add("incomplete_trace","步骤或计量无法全部核对。请检查异步任务、回调冲突、重试和采集上限。");
  if (metrics.metered < metrics.modelCalls) {
    add("missing_usage",`有 ${metrics.modelCalls - metrics.metered} 次调用缺少用量。流式请求请核对最后一段计量。`,
      run.spans.filter(s=>s.kind === "model" && !s.usage).map(s=>s.id));
  }
  if (metrics.missingCache) add("missing_cache",
    `有 ${metrics.missingCache} 次调用无法区分普通输入和缓存读取。请检查缓存用量字段。`);
  if (metrics.missingRate) add("missing_rate",
    `有 ${metrics.missingRate} 次调用没有匹配的单价。请核对供应商和模型名。`);

  const sent = flow.events.filter(e=>e.stage === "sent");
  const gaps = flow.events.reduce((n,e)=>n+e.unknown,0);
  if (flow.dropped || gaps) add("unmatched_context",
    `有 ${gaps} 条工具消息无法核对来源，${flow.dropped} 次观察不完整。请检查调用编号、摘要改写和采集上限。`);
  if (!sent.length && flow.sources.some(s=>s.preparedCopies)) add("unverified_transport",
    "只看到了组装的上下文。给模型客户端接入 run.fetch 才能核对出站次数。");
  const gap = transportGap(flow, metrics.modelCalls, metrics.modelErrors);
  if (gap && flow.transport) add("transport_gap",
    `观察到 ${flow.transport.attempts} 次出站尝试，${flow.transport.returned} 次 HTTP 返回和 ${metrics.modelCalls} 次模型调用。请核对超时、重试和漏记的用量。`);

  const tools = run.spans.filter(s=>s.kind === "tool");
  const byName = new Map<string, typeof tools>();
  for (const tool of tools) {
    const group = byName.get(tool.name) ?? [];
    group.push(tool);
    byName.set(tool.name,group);
  }
  for (const [name, group] of byName) {
    const failed = group.filter(s=>s.status === "error");
    const repeats = group.filter(s=>s.repeated);
    if (failed.length) add("failed_tool",`${name} 失败 ${failed.length} 次。先检查参数与失败原因，再决定是否重试。`,
      failed.map(s=>s.id));
    if (repeats.length) add("repeated_tool",
      `${name} 有 ${repeats.length} 次参数与之前相同。先确认是否在重试、刷新状态或二次校验，确认只读且结果稳定后再复用。`,
      repeats.map(s=>s.id));
  }

  // Avoid suggesting a cache for a single read carried through multiple turns.
  const heavy = [...flow.sources].sort((a,b)=>b.sentBytes - a.sentBytes);
  for (const s of heavy) {
    const duplicates = s.sentCopies - s.sentRequests;
    if (duplicates > 0) add("duplicate_in_request",
      `${s.name} 的同一份结果在单个请求内重复出现，共多带了 ${duplicates} 份。请检查消息拼接。`,
      [s.toolId], duplicates * s.bytes);
    // Do not mistake retry traffic for a growing conversation.
    const successful = sent.filter(e=> e.httpStatus! >= 200 && e.httpStatus! < 300 && e.toolIds.includes(s.toolId)).length;
    const carried = (successful - 1) * s.bytes;
    if (gap && metrics.modelCalls) continue;
    if (carried >= REVIEW_BYTES) add("repeated_context",
      `${s.name} 的一次返回有 ${s.bytes} 字节，出现在 ${successful} 个返回 2xx 的请求中。试着先传摘要，需要明细时再查。保留需要完整证据的案例对照。`,
      [s.toolId], carried);
  }
  return result;
}
