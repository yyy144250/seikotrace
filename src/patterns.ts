export const REVIEW_BYTES = 4096;

/** Describe the distribution across fully observed runs of a tool, including zeros. */
export function repetitionProfile(amounts: readonly number[], affected: number, total: number) {
  const sorted = [...amounts].sort((a,b)=>a-b);
  const quantile = (p:number) => sorted.length ? sorted[Math.ceil(p*sorted.length)-1] : null;
  const peak = quantile(1);
  const pattern = !sorted.length ? "unknown" : !affected ? "none" : affected === 1 ? "isolated" :
    (peak ?? 0) > total / 2 ? "concentrated" : affected >= 3 && affected >= sorted.length/2 ? "recurring" : "occasional";
  return {pattern, eligibleRuns:sorted.length, p50Bytes:quantile(0.5), p95Bytes:quantile(0.95), peakBytes:peak} as const;
}

export function nextStep(pattern: ReturnType<typeof repetitionProfile>["pattern"], carry: number,
                         duplicates: number, repeats: number) {
  const priority = pattern === "unknown" ? "unknown" : carry + duplicates >= REVIEW_BYTES ? "review" :
    carry + duplicates || repeats ? "watch" : "none";
  const recommendation = priority === "watch" && carry + duplicates > 0
    ? "本次范围内的重复量较小，先观察趋势，暂时保留现有工具输出。"
    : guidance(pattern,carry,duplicates,repeats);
  return {priority,recommendation} as const;
}

function guidance(pattern: ReturnType<typeof repetitionProfile>["pattern"], carry: number,
                  duplicates: number, repeats: number) {
  if (pattern === "unknown") return "先接入出站观察，核对失败、重试和缺失的记录。";
  if (duplicates && duplicates >= carry) return "先检查历史消息和工具输出是否被重复拼进同一次请求。";
  if (pattern === "isolated" || pattern === "concentrated")
    return "先复查体积最大的单次运行，确认是否只有少数大输入需要分页。";
  if (carry) return "先传结论和必要标识，保留按需补查明细的能力，再用同一批业务案例验证。";
  if (repeats) return "同一运行里出现同参调用，先排查重试，再考虑复用稳定的只读结果。";
  return "在可核对的运行中未看到重复携带。";
}
