import type { ContextSummary } from "./aggregate.js";
import type { ContextComparison } from "./context-comparison.js";
import { formatComparison } from "./format.js";

const patternNames = {
  unknown:"出站证据不足", none:"未见重复", isolated:"单次出现", occasional:"偶尔出现",
  concentrated:"集中在一次大请求", recurring:"反复出现"
};

const n = (value: number) => value.toLocaleString("en-US");

export function formatContext(s: ContextSummary, limit = 5): string {
  if (!Number.isInteger(limit) || limit < 1 || limit > 4096) throw new RangeError("Invalid row limit");
  if (!s.scope) return "没有匹配的运行记录，请核对时间范围或应用筛选。";
  const lines = [
    `${s.scope.app} / ${s.scope.environment} / ${s.scope.operation} · 共 ${s.runs} 次运行`,
    `业务成功 ${s.ok} · 失败 ${s.error} · 取消 ${s.canceled} · 未标记 ${s.unknown}`,
    `可核对 ${s.completeRuns} 次 · 观察不全或异常 ${s.partialRuns} 次 · 未观察到可读出站 ${s.unobservedRuns} 次`,
    `匹配到的工具内容 ${n(s.sentBytes)} 字节 · 未匹配 ${n(s.unknownMessages)} 份`,
  ];
  if (s.completeRuns) lines.push(`可核对运行中重复携带 ${n(s.reviewBytes)} 字节，需结合任务判断能否精简。`);
  else lines.push("无法判断重复规模。先确认模型客户端已接入 run.fetch，并核对请求是否成功。");
  const focus = s.tools.find(t=>t.priority==="review");
  if (focus) lines.push(`优先检查 ${focus.name}，可核对的重复量为 ${n(focus.reviewBytes)} 字节。`);
  else if (s.completeRuns) lines.push("在可核对样本中，暂无工具达到优先排查阈值。");
  for (const [i,tool] of s.tools.slice(0,limit).entries()) {
    const p = tool.profile;
    lines.push("",`${i+1}. ${tool.name} · ${patternNames[p.pattern]}`,
      `   执行 ${tool.calls} 次，其中同参再次执行 ${tool.repeatedCalls} 次 · 出站匹配 ${tool.sentCopies} 份`,
      `   首次 ${n(tool.firstSeenBytes)} · 跨请求 ${n(tool.carriedBytes)} · 同次重复 ${n(tool.duplicateBytes)} 字节`);
    if (p.eligibleRuns) lines.push(
      `   可核对的 ${p.eligibleRuns} 次运行中有 ${tool.affectedRuns} 次重复，共 ${n(tool.reviewBytes)} 字节`,
      `   每次重复量中位数 ${n(p.p50Bytes!)} · P95 ${n(p.p95Bytes!)} · 峰值 ${n(p.peakBytes!)} 字节`);
    for (const f of tool.fields.slice(0,3)) {
      const note = f.eligibleRuns ? `重复部分的紧凑 JSON 值共 ${n(f.reviewCompactBytes)} 字节` : "缺少完整样本";
      lines.push(`   ${f.name} 采样 ${f.outputs}/${tool.outputs} 份 · ${note}`);
    }
    lines.push("   " + tool.recommendation);
  }
  if (s.tools.length > limit) lines.push(`另有 ${s.tools.length-limit} 个工具，可查看完整 JSON。`);
  lines.push("", "只统计同一次运行内重复出现的工具结果。字节数不能直接换算为 Token 或节省金额。");
  return lines.join("\n");
}

export function formatContextComparison(c: ContextComparison): string {
  const verdict = {
    observed:"本批案例的重复携带量、总携带量和每次业务成功成本均下降。",
    regression:"出现业务回退，先找回被删掉的必要证据。",
    inconclusive:"缺少完整的出站、业务或计价证据，暂不能确认优化。",
    not_observed:"本批案例未同时降低上下文重复量、总携带量和成本。",
  };
  const lines = [verdict[c.verdict]];
  if (c.contextComplete) {
    lines.push(`重复携带 ${n(c.before.reviewBytes)} → ${n(c.after.reviewBytes)} 字节`,
      `全部匹配内容 ${n(c.before.sentBytes)} → ${n(c.after.sentBytes)} 字节`);
    for (const t of c.tools.slice(0,5)) lines.push(`  ${t.name} · 重复量变化 ${n(t.reviewDeltaBytes)} 字节`);
  }
  lines.push("单独核对费用和业务结果",formatComparison(c.business));
  return lines.join("\n");
}
