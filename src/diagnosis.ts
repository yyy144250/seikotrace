import { analyzeContext, MAX_CONTEXT_RUNS } from "./aggregate.js";
import { checkedRuns } from "./cohort.js";
import { parseContextRecord, type ContextRecord } from "./context-record.js";
import { summarize, type Metrics, type Rate } from "./cost.js";
import { REVIEW_BYTES } from "./patterns.js";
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
  advice: ("calls" | "input" | "cache" | "output")[];
  /** Wire repetition per run. Field totals refer to sampled compact values in the second cohort only. */
  tools: {
    name:string; beforeBytes:number; afterBytes:number; deltaBytes:number; affectedRuns:number;
    action:"duplicate" | "carry";
    field:{name:string; reviewCompactBytes:number; eligibleRuns:number} | null;
  }[];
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

// Require recurring observations. A single large payload, sampling gap or
// increased traffic alone cannot justify changing how a tool sends results.
function toolLeads(a:Side, b:Side) {
  const previous = new Map(a.context.tools.map(t=>[t.name,t.reviewBytes]));
  const tools:CostDiagnosis["tools"] = [];
  for (const t of b.context.tools) {
    if (t.profile.pattern!=="recurring" || t.reviewBytes<REVIEW_BYTES) continue;
    const beforeBytes = (previous.get(t.name) ?? 0) / a.summary.runs;
    const afterBytes = t.reviewBytes / b.summary.runs;
    if (afterBytes<=beforeBytes) continue;
    const f = t.fields.find(f=>f.eligibleRuns>=3 && f.reviewCompactBytes>=REVIEW_BYTES);
    tools.push({name:t.name,beforeBytes,afterBytes,deltaBytes:afterBytes-beforeBytes,
      affectedRuns:t.affectedRuns,action:t.reviewDuplicateBytes*2>=t.reviewBytes ? "duplicate" : "carry",
      field:f ? {name:f.name,reviewCompactBytes:f.reviewCompactBytes,eligibleRuns:f.eligibleRuns} : null});
  }
  return tools.sort((x,y)=>y.deltaBytes-x.deltaBytes || compare(x.name,y.name));
}

function advise(a:Side, b:Side, report:CostDiagnosis) {
  const x = a.summary, y = b.summary;
  const rises = (before:bigint|number, after:bigint|number)=>
    BigInt(after)*BigInt(x.runs) > BigInt(before)*BigInt(y.runs);
  if (rises(x.modelCalls,y.modelCalls)) report.advice.push("calls");
  if (rises(x.input,y.input) && rises(a.tokens.uncached+a.tokens.cached,b.tokens.uncached+b.tokens.cached)) {
    report.advice.push("input");
    report.tools = toolLeads(a,b);
  }
  if (x.input && y.input && BigInt(x.cached)*BigInt(y.input)>BigInt(y.cached)*BigInt(x.input))
    report.advice.push("cache");
  if (rises(x.output,y.output) && rises(a.tokens.output,b.tokens.output)) report.advice.push("output");
}

/** Independent cohorts with one price table. This does not establish causal effects. */
export function diagnoseCost(before:readonly ContextRecord[], after:readonly ContextRecord[],
                             rates:readonly Rate[]=[]): CostDiagnosis {
  if (!Array.isArray(before) || !Array.isArray(after) || !Array.isArray(rates))
    throw new TypeError("Expected two context arrays and a price table");
  if (before.length > MAX_CONTEXT_RUNS || after.length > MAX_CONTEXT_RUNS)
    throw new RangeError("Context window too large");
  const left = before.map(parseContextRecord), right = after.map(parseContextRecord);
  const runs = checkedRuns([...left,...right].map(r=>r.run));
  if (runs.some(r=>r.name!==runs[0].name)) throw new TypeError("Expected one operation");
  const table = rates.map(({provider,model,input,cached,output})=>({provider,model,input,cached,output}));
  const a = side(left,table), b = side(right,table);
  const result:CostDiagnosis = {before:a.summary,after:b.summary,issues:issues(a,b),deltaUsd:null,
    volumeUsd:null,unitUsd:null,perRunDeltaUsd:null,models:[],stages:[],tokens:[],advice:[],tools:[]};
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
  if (!result.issues.length && result.perRunDeltaUsd>0) advise(a,b,result);
  return result;
}
