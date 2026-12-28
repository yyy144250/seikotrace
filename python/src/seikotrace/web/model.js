import {parseContextRecord, validateRates, summarize, analyzeContext} from "./engine.js";

export const windows={"1h":1,"24h":24,"7d":168,"30d":720};

const validBounds = range => Number.isSafeInteger(range?.from) && range.from>=0 &&
  Number.isSafeInteger(range.until) && range.until>range.from;
export const detailRange = range => validBounds(range) && range.until-range.from<=86400000;
export function checkWindow(source,requested) {
  if (!validBounds(source) || typeof source.window!=="string" || !Object.hasOwn(windows,source.window) ||
    (requested!==undefined && source.window!==requested) ||
    source.until-source.from!==windows[source.window]*3600000) throw Error("source");
}
export const scopeKey = ({app,environment,name}) => [app,environment,name].join(" · ");

// Never aggregate different services, deployment environments or business tasks.
export function snapshot(data,requested) {
  if (data?.version !== 1 || !Array.isArray(data.records) || typeof data.demo !== "boolean")
    throw Error("format");
  validateRates(data.rates);
  const source=data.source;
  if (detailRange(requested)) {
    if (source?.window!=="detail" || source.from!==requested.from || source.until!==requested.until)
      throw Error("source");
    if (data.records.length>10000) throw Error("limit");
  } else if (source!==undefined || requested!==undefined) checkWindow(source,requested);
  const groups = new Map(), traces = new Set(), requests = new Set();
  for (const raw of data.records) {
    const record = parseContextRecord(raw);
    const {traceId, spans} = record.run;
    if (source && (record.run.startedAt<source.from || record.run.startedAt>=source.until)) throw Error("source");
    if (traces.has(traceId)) throw Error("duplicate");
    traces.add(traceId);
    for (const span of spans) {
      if (!span.requestId) continue;
      if (requests.has(span.requestId)) throw Error("duplicate");
      requests.add(span.requestId);
    }
    const key = scopeKey(record.run);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  for (const group of groups.values()) group.sort((a,b) => b.run.startedAt - a.run.startedAt);
  return {groups, demo:data.demo, rates:data.rates, count:traces.size, source};
}

export function report(records, rates, {cost=true,context=true}={}) {
  const data={records};
  if (cost) data.metrics = summarize(records.map(r=>r.run),rates);
  if (context) {
    data.context = analyzeContext(records);
    data.localHits = records.reduce((n,r)=>n+(r.flow.localHits || 0),0);
  }
  return data;
}

export function windowed(group, days, now=Date.now()) {
  if (!days) return group;
  return group.filter(r=>r.run.startedAt >= now - days * 86400000 && r.run.startedAt < now);
}
