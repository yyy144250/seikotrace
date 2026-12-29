import { analyzeContext } from "./aggregate.js";
import { checkedRuns } from "./cohort.js";
import { parseContextRecord, type ContextRecord } from "./context-record.js";
import { summarize, type Metrics, type Rate } from "./cost.js";
import type { Model, Span } from "./wire.js";

type Stage = Pick<Span, "kind" | "name">;
type Token = {kind: "uncached" | "cached" | "input" | "output"};
type Charge<T> = T & {beforeUsd:number; afterUsd:number; deltaUsd:number};
type Issue = "sample" | "calls" | "dropped" | "metering" | "pricing" | "missing_cache" | "local_cache" |
  "outcome" | "model_error" | "model_mix" | "cache_unknown" | "context";

type Interval = Pick<Metrics, "runs" | "ok" | "modelCalls" | "modelErrors" | "metered" | "priced" |
  "missingRate" | "missingCache" | "dropped" | "input" | "cached" | "cacheReports" | "output" | "costUsd"> & {
  perRunUsd: number | null;
  completeRuns: number;
  reviewBytes: number;
};

export interface CostDiagnosis {
  before: Interval;
  after: Interval;
  issues: Issue[];
  deltaUsd: number | null;
  volumeUsd: number | null;
  unitUsd: number | null;
  perRunDeltaUsd: number | null;
  /** Three decompositions of the same per-run change. Never sum across dimensions. */
  models: Charge<Model>[];
  stages: Charge<Stage>[];
  tokens: Charge<Token>[];
}

function compare(a:string, b:string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function usd(amount:bigint, divisor=1) {
  return Number(`${amount}e-12`) / divisor;
}

// Cross-multiply before converting to JSON numbers. Even a tiny change on top
// of large common charges must survive, including when cohort sizes differ.
function charges(x:bigint, y:bigint, n:number, m:number) {
  return {beforeUsd:usd(x,n), afterUsd:usd(y,m), deltaUsd:usd(y*BigInt(n)-x*BigInt(m),n*m)};
}

type Groups<T> = Map<string, {label:T; amount:bigint}>;
function add<T>(groups:Groups<T>, label:T, amount:bigint) {
  const key = JSON.stringify(label);
  const previous = groups.get(key);
  if (previous) previous.amount += amount;
  else groups.set(key,{label,amount});
}

function differences<T>(a:Groups<T>, b:Groups<T>, n:number, m:number, order:(x:T,y:T)=>number) {
  return Array.from(new Set([...a.keys(), ...b.keys()]), key=>{
    const left = a.get(key), right = b.get(key);
    return {...(left ?? right)!.label,...charges(left?.amount ?? 0n,right?.amount ?? 0n,n,m)};
  }).sort((x,y)=>Math.abs(y.deltaUsd)-Math.abs(x.deltaUsd) || order(x,y));
}

type Side = ReturnType<typeof side>;
function side(records:ContextRecord[], rates:readonly Rate[]) {
  const context = analyzeContext(records);
  const {completeRuns,reviewBytes} = context;
  const models: Groups<Model> = new Map(), stages: Groups<Stage> = new Map();
  const tokens = {uncached:0n,cached:0n,output:0n};
  const metrics = summarize(records.map(r=>r.run),rates,(model,stage,price)=>{
    add(models,model,price.total);
    add(stages,stage,price.total);
    tokens.uncached += price.uncached;
    tokens.cached += price.cached;
    tokens.output += price.output;
  });
  const {runs,ok,modelCalls,modelErrors,metered,priced,missingRate,missingCache,dropped,
    input,cached,cacheReports,output,costUsd} = metrics;
  const calls = !runs || records.some(r=>!r.run.spans.some(s=>s.kind==="model"));
  const local_cache = records.some(r=>!!r.flow.localHits);
  const gaps = {calls, dropped:!!dropped, metering:metered<modelCalls, pricing:!!missingRate,
    missing_cache:!!missingCache, local_cache};
  const perRunUsd = Object.values(gaps).some(Boolean) ? null : costUsd! / runs;
  const summary = {runs,ok,modelCalls,modelErrors,metered,priced,missingRate,missingCache,dropped,
    input,cached,cacheReports,output,costUsd,perRunUsd,completeRuns,reviewBytes};
  const modelError = records.some(r=>r.run.spans.some(s=>s.kind==="model" && s.status!=="ok"));
  const mix = new Map(metrics.models.map(m=>[JSON.stringify([m.provider,m.model]),m.modelCalls]));
  const total = tokens.uncached + tokens.cached + tokens.output;
  return {summary,context,models,stages,tokens,total,gaps,modelError,mix};
}

function issues(a:Side, b:Side) {
  const x = a.summary, y = b.summary;
  const result:Issue[] = [];
  if (x.runs<10 || y.runs<10) result.push("sample");
  for (const key of Object.keys(a.gaps) as (keyof Side["gaps"])[])
    if (a.gaps[key] || b.gaps[key]) result.push(key);
  if (x.ok!==x.runs || y.ok!==y.runs) result.push("outcome");
  if (a.modelError || b.modelError) result.push("model_error");
  if (x.modelCalls && y.modelCalls && (a.mix.size!==b.mix.size || [...a.mix].some(([key,count])=>
    count*y.modelCalls !== (b.mix.get(key) ?? 0)*x.modelCalls))) result.push("model_mix");
  if (x.cacheReports!==x.modelCalls || y.cacheReports!==y.modelCalls) result.push("cache_unknown");
  if (x.completeRuns!==x.runs || y.completeRuns!==y.runs) result.push("context");
  return result;
}

/** Independent cohorts with one price table. This does not establish causal effects. */
export function diagnoseCost(before:readonly ContextRecord[], after:readonly ContextRecord[],
                             rates:readonly Rate[]=[]): CostDiagnosis {
  if (!Array.isArray(before) || !Array.isArray(after) || !Array.isArray(rates))
    throw new TypeError("Expected two context arrays and a price table");
  const left = before.map(parseContextRecord), right = after.map(parseContextRecord);
  const runs = checkedRuns([...left,...right].map(r=>r.run));
  if (runs.some(r=>r.name!==runs[0].name)) throw new TypeError("Expected one operation");
  const table = rates.map(({provider,model,input,cached,output})=>({provider,model,input,cached,output}));
  const a = side(left,table), b = side(right,table);
  const result:CostDiagnosis = {before:a.summary,after:b.summary,issues:issues(a,b),deltaUsd:null,
    volumeUsd:null,unitUsd:null,perRunDeltaUsd:null,models:[],stages:[],tokens:[]};
  const n = a.summary.runs, m = b.summary.runs;
  if (result.issues.includes("sample") || a.summary.perRunUsd===null || b.summary.perRunUsd===null)
    return result;

  result.deltaUsd = usd(b.total-a.total);
  result.volumeUsd = usd(a.total*BigInt(m-n),n);
  result.unitUsd = usd(b.total*BigInt(n)-a.total*BigInt(m),n);
  result.perRunDeltaUsd = charges(a.total,b.total,n,m).deltaUsd;
  result.models = differences(a.models,b.models,n,m,(x,y)=>compare(x.provider,y.provider) || compare(x.model,y.model));
  result.stages = differences(a.stages,b.stages,n,m,(x,y)=>compare(x.kind,y.kind) || compare(x.name,y.name));
  const x = a.tokens, y = b.tokens;
  if (result.issues.includes("cache_unknown"))
    result.tokens.push({kind:"input",...charges(x.uncached+x.cached,y.uncached+y.cached,n,m)});
  else for (const kind of ["uncached","cached"] as const)
    result.tokens.push({kind,...charges(x[kind],y[kind],n,m)});
  result.tokens.push({kind:"output",...charges(x.output,y.output,n,m)});
  return result;
}
