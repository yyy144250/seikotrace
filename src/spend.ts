import {parseSummary, type SummaryBucket, type SummaryWindow} from "./summary.js";

const metrics = ["runs", "ok", "modelCalls", "metered", "priced", "dropped",
  "input", "output", "cached", "cacheReports"] as const;

type Interval = Pick<SummaryBucket, "from" | "until" | "costUsd" | typeof metrics[number]> & {
  /** Null when any recorded step, usage or price is missing. */
  perRunUsd: number | null;
};

export interface SpendInsight {
  status: "insufficient" | "partial" | "stable" | "increase" | "decrease";
  reason: "window" | "sample" | "calls" | "dropped" | "metering" | "pricing" | null;
  before: Interval | null;
  after: Interval | null;
  deltaUsd: number | null;
  /** Relative change, e.g. 0.2 = +20%. Undefined ratios remain null. */
  change: number | null;
  volumeUsd: number | null;
  unitUsd: number | null;
  driver: "volume" | "unit" | null;
  signal: "calls" | "input" | "output" | "cache" | null;
  evidenceFrom: number | null;
}

function interval(rows: SummaryBucket[], from: number, until: number): Interval {
  const sums = Object.fromEntries(metrics.map(k => [k, 0])) as Record<typeof metrics[number], number>;
  let cost = 0;
  for (const row of rows) {
    for (const key of metrics) {
      sums[key] += row[key];
      if (!Number.isSafeInteger(sums[key])) throw new RangeError("Spend counter overflow");
    }
    cost += row.costUsd ?? 0;
  }
  if (!Number.isFinite(cost)) throw new RangeError("Spend amount overflow");
  const complete = sums.priced > 0 && sums.priced === sums.modelCalls && !sums.dropped;
  return {...sums, from, until, costUsd:sums.priced ? cost : null, perRunUsd:complete ? cost / sums.runs : null};
}

/** Compare adjacent periods of the same length on one validated, uniformly priced summary.
 * Discard partial edges and, for odd lengths, the oldest full bucket. Gaps still count as time.
 */
export function analyzeSpend(value: unknown, query: SummaryWindow): SpendInsight {
  const {buckets} = parseSummary(value, query);
  const {from, until, step} = query;
  const end = until - until % step;
  const length = Math.floor((end - from) / step / 2) * step;
  const result: SpendInsight = {status:"insufficient", reason:"window", before:null, after:null,
    deltaUsd:null, change:null, volumeUsd:null, unitUsd:null, driver:null, signal:null, evidenceFrom:null};
  if (length <= 0) return result;
  const split = end - length;
  const rows = buckets.filter(b => b.from >= split - length && b.until <= end);
  const current = rows.filter(b => b.from >= split);
  const a = result.before = interval(rows.filter(b => b.from < split), split - length, split);
  const b = result.after = interval(current, split, end);
  const gap = rows.find(r => r.dropped) ?? rows.find(r => r.metered < r.modelCalls) ??
    rows.find(r => r.priced < r.modelCalls);
  if (gap) {
    result.status = "partial";
    result.reason = gap.dropped ? "dropped" : gap.metered < gap.modelCalls ? "metering" : "pricing";
    result.evidenceFrom = gap.from;
    return result;
  }
  if (a.runs < 10 || b.runs < 10) return {...result, reason:"sample"};
  if (a.perRunUsd === null || b.perRunUsd === null || a.costUsd === null || b.costUsd === null)
    return {...result, reason:"calls"};

  const delta = b.costUsd - a.costUsd;
  const volume = (b.runs - a.runs) * a.perRunUsd;
  const unit = delta - volume;
  const change = a.costUsd ? delta / a.costUsd : null;
  if (![volume, unit, change ?? 0].every(Number.isFinite)) throw new RangeError("Spend change overflow");
  const significant = delta !== 0 && (change === null || Math.abs(change) >= 0.2 - Number.EPSILON);
  const peak = current.reduce((best, row) => (row.costUsd ?? -1) >= (best.costUsd ?? -1) ? row : best);
  return {...result, status:!significant ? "stable" : delta > 0 ? "increase" : "decrease",
    reason:null, deltaUsd:delta, change, volumeUsd:volume, unitUsd:unit,
    driver:significant ? Math.abs(volume) >= Math.abs(unit) ? "volume" : "unit" : null,
    signal:significant && unit > 0 && delta > 0 ? signal(a,b) : null,
    evidenceFrom:peak.from};
}

// Surface one observable lead, never a causal explanation or projected savings.
// Normalize calls by runs and tokens by calls so traffic alone cannot trigger these hints.
function signal(a: Interval, b: Interval): SpendInsight["signal"] {
  // Cross-multiply safe integer counters so an exact +20% survives division rounding.
  const rises = (x: number, n: number, y: number, m: number) =>
    x > 0 && 5n * BigInt(y) * BigInt(n) >= 6n * BigInt(x) * BigInt(m);
  if (rises(a.modelCalls, a.runs, b.modelCalls, b.runs)) return "calls";
  if (rises(a.input, a.modelCalls, b.input, b.modelCalls)) return "input";
  if (rises(a.output, a.modelCalls, b.output, b.modelCalls)) return "output";
  if (a.cacheReports === a.modelCalls && b.cacheReports === b.modelCalls && a.input && b.input &&
      (BigInt(a.cached) * BigInt(b.input) - BigInt(b.cached) * BigInt(a.input)) * 10n >=
        BigInt(a.input) * BigInt(b.input)) return "cache";
  return null;
}
