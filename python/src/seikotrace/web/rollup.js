import {analyzeSpend, parseSummary, summarize, diagnoseCost} from "./engine.js";
import {checkWindow, detailRange, scopeKey, snapshot} from "./model.js";

const steps={"1h":300000, "24h":3600000, "7d":3600000, "30d":86400000};
const counters=["runs","ok","error","canceled","unknown","modelCalls","metered","input",
  "output","cached","cacheReports","priced","dropped"];

// Boundaries stay on the UTC grid even when the rolling window starts mid-bucket.
function intervals({from,until},step) {
  const parts=[];
  while (from<until) {
    const end=Math.min(until,from+(step-from%step));
    parts.push({from,until:end});
    from=end;
  }
  return parts;
}

function totals(buckets) {
  const total=Object.fromEntries(counters.map(key=>[key,0]));
  let amount=0;
  for (const bucket of buckets) {
    for (const key of counters) {
      total[key]+=bucket[key];
      if (!Number.isSafeInteger(total[key])) throw Error("overflow");
    }
    amount+=bucket.costUsd??0;
  }
  if (!Number.isSafeInteger(total.input+total.output) || !Number.isFinite(amount)) throw Error("overflow");
  total.costUsd=total.priced?amount:null;
  return total;
}

export function rollup(data,requested) {
  if (data?.version!==2 || typeof data.demo!=="boolean" || Object.keys(data).length!==5)
    throw Error("format");
  const {source,demo}=data;
  checkWindow(source,requested);
  const step=steps[source.window];
  const {scope,buckets}=parseSummary({scope:data.scope,buckets:data.buckets},
    {from:source.from,until:source.until,step});
  const byStart=new Map(buckets.map(b=>[b.from,b]));
  const periods=intervals(source,step).map(range=>({...range,metrics:byStart.get(range.from)??null}));
  const insight=analyzeSpend({scope,buckets},{from:source.from,until:source.until,step});
  return {source,demo,step,periods,insight,scope:scopeKey(scope),totals:totals(buckets)};
}

export function bucketSnapshot(data,requested,summary) {
  if (!detailRange(requested) || requested.from<summary.source.from || requested.until>summary.source.until)
    throw Error("source");
  const db=snapshot(data,requested);
  if (db.demo!==summary.demo || db.groups.size>1 || (db.count && !db.groups.has(summary.scope)))
    throw Error("source");
  return db;
}

export function smallerRanges(range) {
  if (!detailRange(range)) throw Error("source");
  const width=range.until-range.from;
  const step=[300000,60000,10000,1000].find(value=>value<width);
  return step?intervals(range,step):[];
}

// Compare like-for-like detail only when both sides fit the existing detail API.
export function diagnosisLimit({before,after}) {
  if (!detailRange(before) || !detailRange(after)) return "请改选 24 小时或 1 小时，再拆解费用。";
  if (before.runs>10000 || after.runs>10000) return "单段超过一万次运行，请缩短时间后再拆解费用。";
  return "";
}

function priceKey(rates) {
  return JSON.stringify(rates.map(({provider,model,input,cached,output})=>
    JSON.stringify([provider,model,input,cached,output])).sort());
}

async function checkedDetail(read,summary,range) {
  const request={from:range.from,until:range.until};
  const db=bucketSnapshot(await read(request),request,summary);
  const rows=db.groups.get(summary.scope) || [];
  if (rows.length!==range.runs) throw Error("stale");
  // Check every original bucket, including empty ones. Late writes can change the result.
  const groups=new Map();
  for (const {run} of rows) {
    const from=run.startedAt-run.startedAt%summary.step;
    if (!groups.has(from)) groups.set(from,[]);
    groups.get(from).push(run);
  }
  for (const {from,metrics} of summary.periods) {
    if (from<range.from || from>=range.until) continue;
    const runs=groups.get(from);
    if (!runs && !metrics) continue;
    if (!runs || !metrics) throw Error("stale");
    const m=summarize(runs,db.rates);
    if (counters.some(k=>m[k]!==metrics[k]) || m.costUsd!==metrics.costUsd) throw Error("stale");
  }
  return {rows,rates:db.rates};
}

export async function loadDiagnosis(read,summary) {
  if (summary.insight.reason || diagnosisLimit(summary.insight)) throw Error("limit");
  const a=await checkedDetail(read,summary,summary.insight.before);
  const b=await checkedDetail(read,summary,summary.insight.after);
  if (priceKey(a.rates)!==priceKey(b.rates)) throw Error("stale");
  return diagnoseCost(a.rows,b.rows,a.rates);
}
