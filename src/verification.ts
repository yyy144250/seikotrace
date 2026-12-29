import { contextEvidence, type ContextCase, type ContextComparison } from "./context-comparison.js";
import type { Comparison } from "./compare.js";
import type { Metrics, Rate } from "./cost.js";
import type { ContextSummary } from "./aggregate.js";

export type OptimizationGoal = "cost" | "context";
type Blocker = Comparison["blockers"][number] | "local_cache" | "incomplete_context" | "canceled";

function snapshot(pairs: readonly ContextCase[], metrics: Metrics, context: ContextSummary) {
  const local = new Set(pairs.filter(p => p.record.flow.localHits).map(p => p.caseId));
  const measured = pairs.every(p => p.record.run.spans.some(s => s.kind === "model")) &&
    !local.size && !metrics.dropped && metrics.metered === metrics.modelCalls;
  const priced = measured && metrics.coverage === "full";
  const complete = context.completeRuns === context.runs;
  return {local, summary:{runs:metrics.runs, ok:metrics.ok, modelCalls:metrics.modelCalls,
    input: measured ? metrics.input : null,
    costUsd: priced ? metrics.costUsd : null, perSuccessUsd: priced ? metrics.perSuccessUsd : null,
    reviewBytes: complete ? context.reviewBytes : null, sentBytes: complete ? context.sentBytes : null}};
}

/** Caller confirms the same scenarios on both sides. These are observations, not causal estimates. */
export function verifyOptimization(before: readonly ContextCase[], after: readonly ContextCase[],
                                   rates: readonly Rate[] = [], goal: OptimizationGoal = "cost") {
  return verificationEvidence(before,after,rates,goal).verification;
}

export function verificationEvidence(before: readonly ContextCase[], after: readonly ContextCase[],
                                     rates: readonly Rate[], goal: OptimizationGoal) {
  if (goal !== "context" && goal !== "cost") throw new TypeError("Invalid optimization goal");
  if (before.length > 500 || after.length > 500) throw new RangeError("At most 500 case pairs");
  for (const side of [before,after]) {
    if (!Array.isArray(side) || side.some(p => !p || Object.keys(p).some(k => k !== "caseId" && k !== "record")))
      throw new TypeError("Expected caseId and record");
  }
  const {report,charges,left,right} = contextEvidence(before, after, rates);
  const {business, reviewDeltaBytes, sentDeltaBytes, tools} = report;
  const a = snapshot(left,business.before,report.before), b = snapshot(right,business.after,report.after);
  const blockers: Blocker[] = [...business.blockers];
  const local = !!(a.local.size || b.local.size);
  if (local) blockers.push("local_cache");
  if (business.before.canceled || business.after.canceled) blockers.push("canceled");
  if (goal === "context" && !report.contextComplete) blockers.push("incomplete_context");
  const deltaUsd = local ? null : business.costDeltaUsd;
  const perSuccessDeltaUsd = local ? null : business.perSuccessDeltaUsd;
  const change = deltaUsd !== null && a.summary.costUsd ? deltaUsd / a.summary.costUsd : null;
  const cases = business.cases.map(row => a.local.has(row.caseId) || b.local.has(row.caseId)
    ? {...row, inputDelta:null, costDeltaUsd:null} : row);
  const verdict: ContextComparison["verdict"] = business.quality.regressed.length ? "regression" :
    blockers.length ? "inconclusive" : goal === "context" ? report.verdict : business.savings;
  const verification = {goal, verdict, blockers, before:a.summary, after:b.summary, deltaUsd, perSuccessDeltaUsd,
    change, reviewDeltaBytes, sentDeltaBytes, cases, tools};
  return {verification,charges};
}
export type OptimizationResult = ReturnType<typeof verifyOptimization>;
