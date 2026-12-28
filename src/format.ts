import type { Comparison } from "./compare.js";
import type { Report } from "./tracer.js";
import { contextTimeline } from "./timeline.js";

const status = {ok:"成功", error:"失败", canceled:"取消", unknown:"未标记"};
const reasons = {
  incomplete_cost: "费用覆盖不完整", unknown_outcome: "部分业务结果未知",
  no_success: "有一组没有成功案例", regression: "原先成功的案例失败了",
  model_mix_changed: "模型或调用占比发生变化",
};

function usd(value: number | null) {
  return value === null ? "未知" : (value < 0 ? "-$" : "$") + Math.abs(Number(value.toPrecision(10))).toLocaleString("en-US", {
    minimumFractionDigits: 6, maximumFractionDigits: 12
  });
}

/** Format a local SDK report. UTF-8 sizes describe content, never billed tokens. */
export function formatReport({run, metrics: m, flow, insights}: Report): string {
  const lines = [
    `${run.app} / ${run.name} · 业务${status[run.status]} · ${m.modelCalls} 次模型调用 · ${m.toolCalls} 次工具调用`,
    `计量 ${m.metered}/${m.modelCalls} · 已知输入 ${m.metered ? m.input : "未知"} · 输出 ${m.metered ? m.output : "未知"} Token`,
    `计价 ${m.priced}/${m.modelCalls} · ${m.coverage === "full" ? "估算成本" : "已计价小计"} ${usd(m.costUsd)}`,
  ];
  const sent = contextTimeline(flow);
  if (flow.localHits) lines.push(`框架本地缓存命中 ${flow.localHits} 次，沿用已有回复。`);
  if (sent.length) lines.push("出站顺序 · 只统计匹配到的工具原文字节，含重试");
  for (const t of sent) {
    const tools = t.tools.map(i => i.name + (i.copies > 1 ? " × " + i.copies : "")).join("、");
    lines.push(`  #${t.requestIndex} · HTTP ${t.httpStatus} · 首次 ${t.firstSeenBytes} · 跨请求 ${t.carriedBytes} · 同次重复 ${t.duplicateBytes}` +
      (t.unknown ? ` · 未匹配 ${t.unknown} 份` : "") + (tools ? " · " + tools : ""));
  }
  if (flow.sources.length) lines.push("工具结果按已匹配的原文统计，每行对应一次工具返回。");
  for (const s of [...flow.sources].sort((a,b)=> b.sentBytes - a.sentBytes)) {
    const requests = sent.filter(e=>e.tools.some(t=>t.toolId === s.toolId)).map(e=>"#" + e.requestIndex);
    const detail = requests.length
      ? `出站 ${s.sentCopies} 份，共 ${s.sentBytes} 字节（${requests.join("、")}）`
      : "未核实出站";
    lines.push(`  ${s.name} · ${s.bytes} 字节 · 框架匹配 ${s.preparedCopies} 份 · ${detail}`);
    if (s.fields) {
      const values = s.fields.map(f=>`${f.name} ${f.bytes} 字节`);
      lines.push("    顶层字段（单份紧凑 JSON 值） " + values.join("、"));
    }
  }
  for (const item of insights) lines.push("· " + item.message);
  return lines.join("\n");
}

export function formatComparison(c: Comparison): string {
  const outcome = {
    observed:"本组案例的总费用和每次成功成本均下降",
    not_observed:"本组案例未同时降低总费用和每次成功成本",
    inconclusive:"暂不能确认节省",
  };
  const lines = [
    outcome[c.savings],
    `业务成功 ${c.before.ok}/${c.before.runs} → ${c.after.ok}/${c.after.runs}`,
    `全部尝试的估算成本 ${usd(c.before.coverage === "full" ? c.before.costUsd : null)} → ${usd(c.after.coverage === "full" ? c.after.costUsd : null)}`,
    `每次业务成功成本 ${usd(c.before.perSuccessUsd)} → ${usd(c.after.perSuccessUsd)}`,
  ];
  for (const reason of c.blockers) lines.push("· " + reasons[reason]);
  for (const item of c.cases) {
    lines.push(`  ${item.caseId} · ${status[item.before]} → ${status[item.after]} · 输入变化 ${item.inputDelta ?? "未知"} Token · 费用变化 ${usd(item.costDeltaUsd)}`);
  }
  return lines.join("\n");
}
