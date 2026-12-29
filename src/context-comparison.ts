import { analyzeContext, type ContextSummary } from "./aggregate.js";
import { pairedEvidence, type Comparison } from "./compare.js";
import { parseContextRecord, type ContextRecord } from "./context-record.js";
import type { Rate } from "./cost.js";

export interface ContextCase {
  caseId: string;
  record: ContextRecord;
}

export interface ContextComparison {
  before: ContextSummary;
  after: ContextSummary;
  /** Business outcomes and metering repriced independently from context volume. */
  business: Comparison;
  verdict: "observed" | "regression" | "inconclusive" | "not_observed";
  contextComplete: boolean;
  reviewDeltaBytes: number | null;
  sentDeltaBytes: number | null;
  tools: {name:string; reviewDeltaBytes:number; sentDeltaBytes:number}[];
}

function pairs(input: readonly ContextCase[]) {
  return input.map(({caseId,record})=>({caseId,record:parseContextRecord(record)}));
}

/** Pair by externally assigned business case, never by time, model name or content. */
export function compareContext(before: readonly ContextCase[], after: readonly ContextCase[],
                               rates: readonly Rate[] = []): ContextComparison {
  return contextEvidence(before,after,rates).report;
}

export function contextEvidence(before: readonly ContextCase[], after: readonly ContextCase[], rates: readonly Rate[]) {
  const left = pairs(before), right = pairs(after);
  const run = ({caseId,record}: ContextCase) => ({caseId,run:record.run});
  const {business,...charges} = pairedEvidence(left.map(run),right.map(run),rates);
  const a = analyzeContext(left.map(p=>p.record)), b = analyzeContext(right.map(p=>p.record));
  const contextComplete = [a,b].every(s=>s.completeRuns===s.runs);
  const reviewDeltaBytes = contextComplete ? b.reviewBytes - a.reviewBytes : null;
  const sentDeltaBytes = contextComplete ? b.sentBytes - a.sentBytes : null;
  const deltas = new Map<string,ContextComparison["tools"][number]>();
  if (contextComplete) {
    for (const [group,sign] of [[a,-1],[b,1]] as const) {
      for (const {name,reviewBytes,sentBytes} of group.tools) {
        const row = deltas.get(name) ?? {name, reviewDeltaBytes:0, sentDeltaBytes:0};
        row.reviewDeltaBytes += sign * reviewBytes;
        row.sentDeltaBytes += sign * sentBytes;
        deltas.set(name,row);
      }
    }
  }
  const tools = [...deltas.values()].sort((x,y)=>x.reviewDeltaBytes-y.reviewDeltaBytes ||
    (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
  const verdict = business.quality.regressed.length ? "regression" :
    reviewDeltaBytes === null || sentDeltaBytes === null || business.savings === "inconclusive" ? "inconclusive" :
    reviewDeltaBytes < 0 && sentDeltaBytes < 0 && business.savings === "observed" ? "observed" : "not_observed";
  const report:ContextComparison = {before:a, after:b, business, contextComplete, reviewDeltaBytes, sentDeltaBytes, tools, verdict};
  return {report,charges,left,right};
}
