import { checkedRuns } from "./cohort.js";
import { dollars, summarize, type Metrics, type Rate, type Totals } from "./cost.js";
import { validKey, type Model, type Run, type Span, type Status } from "./wire.js";

export interface CaseRun {
  /** Fixed, non-sensitive scenario label. Give independent repetitions distinct labels. */
  caseId: string;
  run: Run;
}

type Stage = Pick<Span, "kind" | "name">;
type Delta<T> = T & {costDeltaUsd: number | null};
type Blocker = "incomplete_cost" | "unknown_outcome" | "no_success" | "regression" | "model_mix_changed";

export interface Comparison {
  before: Metrics;
  after: Metrics;
  cases: {
    caseId: string;
    before: Status;
    after: Status;
    inputDelta: number | null;
    costDeltaUsd: number | null;
  }[];
  quality: {regressed: string[]; improved: string[]; unknown: string[]};
  /** All signed differences are after minus before, using the same rates. */
  costDeltaUsd: number | null;
  perSuccessDeltaUsd: number | null;
  models: Delta<Model>[];
  stages: Delta<Stage>[];
  blockers: Blocker[];
  /** Observed only when both spend and cost per success fell on this sample. */
  savings: "observed" | "not_observed" | "inconclusive";
}

function indexCases(cases: readonly CaseRun[]) {
  if (!Array.isArray(cases) || !cases.length) throw new TypeError("Expected a non-empty set of cases");
  const byId = new Map<string, Run>();
  for (const entry of cases) {
    if (!entry || !validKey(entry.caseId) || Object.keys(entry).some(k => k !== "caseId" && k !== "run"))
      throw new TypeError("Invalid comparison case");
    if (byId.has(entry.caseId)) throw new TypeError("Duplicate caseId");
    byId.set(entry.caseId,entry.run);
  }
  return byId;
}

// Compare call shares, so removing a retry of the sole model is still measurable.
function mix(runs: readonly Run[]) {
  const calls = new Map<string,bigint>();
  let total = 0n;
  for (const run of runs) {
    for (const span of run.spans) {
      if (span.kind !== "model") continue;
      const key = JSON.stringify([span.provider,span.model]);
      calls.set(key,(calls.get(key) ?? 0n) + 1n);
      total++;
    }
  }
  return {calls,total};
}

function changed(a: ReturnType<typeof mix>, b: ReturnType<typeof mix>) {
  if (a.calls.size !== b.calls.size) return true;
  for (const [key,n] of a.calls) {
    if (n * b.total !== (b.calls.get(key) ?? 0n) * a.total) return true;
  }
  return false;
}

// An absent group contributes zero only when both sets were fully priced.
function differences<T extends object>(before: (T & Totals)[], after: (T & Totals)[],
  label: (row: T) => T, amounts: Map<string,bigint>, complete: boolean): Delta<T>[] {
  const rows = new Map<string,Delta<T>>();
  for (const group of [before,after]) {
    for (const row of group) {
      const identity = label(row);
      const key = JSON.stringify(identity);
      const costDeltaUsd = complete ? dollars(amounts.get(key)!) : null;
      rows.set(key,{...identity,costDeltaUsd});
    }
  }
  return Array.from(rows.values());
}

/** Offline paired comparison. Reject missing pairs, mixed tasks and replays across either side. */
export function compareRuns(before: readonly CaseRun[], after: readonly CaseRun[], rates: readonly Rate[]): Comparison {
  return pairedEvidence(before,after,rates).business;
}

// Preserve exact charges for policy comparisons without exposing bigint in JSON reports.
export function pairedEvidence(before: readonly CaseRun[], after: readonly CaseRun[], rates: readonly Rate[]) {
  const amounts = new Map<string,{before:bigint;after:bigint}>();
  const a = indexCases(before), b = indexCases(after);
  const ids = Array.from(a.keys()).sort();
  if (a.size !== b.size || ids.some(id => !b.has(id))) throw new TypeError("Expected matching caseIds");
  const runs = checkedRuns([...ids.map(id => a.get(id)!),...ids.map(id => b.get(id)!)]);
  if (runs.some(run => run.name !== runs[0].name)) throw new TypeError("Expected a single run name");
  const left = runs.slice(0,ids.length), right = runs.slice(ids.length);
  const first = summarize(left,rates), second = summarize(right,rates);

  // Preserve trillionths until after subtraction, including model and stage deltas.
  const models = new Map<string,bigint>(), stages = new Map<string,bigint>();
  const measure = (run: Run, sign: bigint) => {
    let amount = 0n;
    const metrics = summarize([run],rates,(model,stage,charge) => {
      amount += charge.total;
      const m = JSON.stringify(model), s = JSON.stringify(stage);
      models.set(m,(models.get(m) ?? 0n) + sign * charge.total);
      stages.set(s,(stages.get(s) ?? 0n) + sign * charge.total);
    });
    return {metrics,amount};
  };
  let beforeAmount = 0n, afterAmount = 0n;
  const quality: Comparison["quality"] = {regressed:[],improved:[],unknown:[]};
  const cases: Comparison["cases"] = [];
  let complete = first.coverage === "full" && second.coverage === "full";
  let modelChange = changed(mix(left),mix(right));
  ids.forEach((id,i) => {
    const old = left[i].status, next = right[i].status;
    if (old === "unknown" || next === "unknown") quality.unknown.push(id);
    else if (old === "ok" && next !== "ok") quality.regressed.push(id);
    else if (old !== "ok" && next === "ok") quality.improved.push(id);
    // A fully priced cohort could still hide a case with no recorded model calls.
    const x = mix([left[i]]), y = mix([right[i]]);
    if (!x.total || !y.total) complete = false;
    if (changed(x,y)) modelChange = true;
    const {metrics:previous,amount:oldAmount} = measure(left[i],-1n);
    const {metrics:current,amount:newAmount} = measure(right[i],1n);
    amounts.set(id,{before:oldAmount,after:newAmount});
    beforeAmount += oldAmount;
    afterAmount += newAmount;
    const measured = [previous,current].every(row => row.modelCalls > 0 && !row.dropped && row.metered === row.modelCalls);
    const priced = previous.coverage === "full" && current.coverage === "full";
    cases.push({caseId:id, before:old, after:next,
      inputDelta: measured ? current.input - previous.input : null,
      costDeltaUsd: priced ? dollars(newAmount - oldAmount) : null});
  });

  const blockers: Blocker[] = [];
  if (!complete) blockers.push("incomplete_cost");
  if (quality.unknown.length) blockers.push("unknown_outcome");
  if (!first.ok || !second.ok) blockers.push("no_success");
  if (quality.regressed.length) blockers.push("regression");
  if (modelChange) blockers.push("model_mix_changed");

  const costDeltaUsd = complete ? dollars(afterAmount - beforeAmount) : null;
  const perSuccessDeltaUsd = complete && first.perSuccessUsd !== null && second.perSuccessUsd !== null
    ? dollars(afterAmount * BigInt(first.ok) - beforeAmount * BigInt(second.ok)) / (first.ok * second.ok)
    : null;
  const lower = costDeltaUsd !== null && costDeltaUsd < 0 && perSuccessDeltaUsd !== null && perSuccessDeltaUsd < 0;
  const business:Comparison = {
    before:first, after:second, cases, quality, costDeltaUsd, perSuccessDeltaUsd,
    models:differences<Model>(first.models,second.models,({provider,model}) => ({provider,model}),models,complete),
    stages:differences<Stage>(first.stages,second.stages,({kind,name}) => ({kind,name}),stages,complete),
    blockers, savings:blockers.length ? "inconclusive" : lower ? "observed" : "not_observed"
  };
  return {business, amounts, beforeAmount, afterAmount};
}
