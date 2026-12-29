import { transportGap } from "./coverage.js";
import { parseContextRecord, type ContextRecord } from "./context-record.js";
import { FieldTotals } from "./field-totals.js";
import { repetitionProfile, nextStep } from "./patterns.js";
import { validKey, validName } from "./wire.js";

export const MAX_CONTEXT_RUNS = 100000;

export interface ContextFilter {
  app?: string;
  environment?: string;
  operation?: string;
  /** UTC epoch milliseconds. Start inclusive, end exclusive. */
  from?: number;
  until?: number;
}

export interface ToolContext {
  name: string;
  runs: number;
  calls: number;
  repeatedCalls: number;
  outputs: number;
  preparedBytes: number;
  sentCopies: number;
  sentBytes: number;
  firstSeenBytes: number;
  carriedBytes: number;
  duplicateBytes: number;
  /** Repetition from fully observed, 2xx-only runs, not monetary savings. */
  reviewBytes: number;
  reviewDuplicateBytes: number;
  affectedRuns: number;
}

function tool(name: string): ToolContext {
  return {name,runs:0,calls:0,repeatedCalls:0,outputs:0,preparedBytes:0,sentCopies:0,
    sentBytes:0,firstSeenBytes:0,carriedBytes:0,duplicateBytes:0,reviewBytes:0,reviewDuplicateBytes:0,affectedRuns:0};
}

function validate(f: ContextFilter) {
  const {app,environment,operation,from,until} = f;
  const time = (n:number) => Number.isSafeInteger(n) && n >= 0;
  if (Object.keys(f).some(k=>!["app","environment","operation","from","until"].includes(k)) ||
      app !== undefined && !validKey(app) || environment !== undefined && !validKey(environment) ||
      operation !== undefined && !validName(operation) || from !== undefined && !time(from) ||
      until !== undefined && !time(until) || from !== undefined && until !== undefined && from >= until)
    throw new TypeError("Invalid context filter");
}

// Keep counters, bounded numeric observations and deduplication keys. Do not join content across runs.
export function createContextAnalyzer(filter: ContextFilter = {}) {
  if (!filter || typeof filter !== "object" || Array.isArray(filter) ||
      ![Object.prototype,null].includes(Object.getPrototypeOf(filter))) throw new TypeError("Invalid context filter");
  const query = {...filter};
  validate(query);
  let scope: {app:string;environment:string;operation:string} | undefined;
  const traces = new Set<string>(), requests = new Set<string>();
  const tools = new Map<string,ToolContext>();
  const fields = new FieldTotals();
  const amounts = new Map<string,number[]>();
  let samples = 0;
  const days = new Map<number,{dayStart:number;runs:number;completeRuns:number;reviewBytes:number;sentBytes:number}>();
  const totals = {runs:0, completeRuns:0, partialRuns:0, unobservedRuns:0, matchedRequests:0,
    unknownMessages:0, sentBytes:0, reviewBytes:0, ok:0, error:0, canceled:0, unknown:0};
  let first: number | null = null, last: number | null = null;

  function add(record: ContextRecord) {
    const {run,flow} = parseContextRecord(record);
    const {app,environment,name:operation,startedAt} = run;
    if (query.app !== undefined && query.app !== app ||
        query.environment !== undefined && query.environment !== environment ||
        query.operation !== undefined && query.operation !== operation ||
        query.from !== undefined && startedAt < query.from ||
        query.until !== undefined && startedAt >= query.until) return false;
    if (scope && (app !== scope.app || environment !== scope.environment || operation !== scope.operation))
      throw new TypeError("Filter to one application, environment and operation");
    const ids = run.spans.flatMap(s=>s.requestId ? [s.requestId] : []);
    if (traces.has(run.traceId) || ids.some(id=>requests.has(id))) throw new TypeError("Duplicate run or request");

    const events = flow.events.filter(e=>e.stage === "sent");
    const models = run.spans.filter(s=>s.kind === "model");
    const gaps = events.reduce((n,e)=>n+e.unknown,0);
    const observed = !!events.length;
    // A local cache hit bypasses the observed transport. Preserve raw counts but
    // don't treat this run as complete evidence for a context optimization.
    const complete = observed && !!flow.transport && !flow.localHits && !flow.dropped && !run.dropped && !gaps &&
      models.every(m=>m.status === "ok") &&
      events.length === flow.transport.attempts && flow.transport.errors === 0 &&
      !transportGap(flow, models.length, models.filter(m=>m.status==="error").length);
    const local = new Map<string, ToolContext>();
    for (const span of run.spans) {
      if (span.kind !== "tool") continue;
      const row = local.get(span.name) ?? tool(span.name);
      row.calls++;
      if (span.repeated) row.repeatedCalls++;
      local.set(span.name,row);
    }
    let bytes = 0;
    for (const s of flow.sources) {
      const row = local.get(s.name)!;
      row.outputs++;
      row.preparedBytes += s.preparedBytes;
      row.sentBytes += s.sentBytes;
      row.sentCopies += s.sentCopies;
      row.firstSeenBytes += s.sentCopies ? s.bytes : 0;
      row.carriedBytes += Math.max(0,s.sentRequests - 1) * s.bytes;
      row.duplicateBytes += (s.sentCopies - s.sentRequests) * s.bytes;
      bytes += s.sentBytes;
    }
    // Limit unique labels and IDs, failing explicitly before mutating any counters.
    if (traces.size >= MAX_CONTEXT_RUNS || requests.size + ids.length > 1000000 ||
        samples + (complete ? local.size : 0) > 1000000 ||
        tools.size + [...local.keys()].filter(k=>!tools.has(k)).length > 4096 ||
        !Number.isSafeInteger(totals.sentBytes + bytes) || !Number.isSafeInteger(totals.unknownMessages + gaps))
      throw new RangeError("Context window too large");
    for (const row of local.values()) {
      if (!Number.isSafeInteger((tools.get(row.name)?.preparedBytes ?? 0) + row.preparedBytes))
        throw new RangeError("Context window too large");
    }
    fields.add(flow.sources, complete);
    scope ??= {app,environment,operation};
    traces.add(run.traceId);
    for (const id of ids) requests.add(id);
    first = Math.min(first ?? startedAt,startedAt);
    last = Math.max(last ?? startedAt,startedAt);
    totals.runs++;
    totals[run.status]++;
    totals[complete ? "completeRuns" : observed ? "partialRuns" : "unobservedRuns"]++;
    totals.matchedRequests += events.length;
    totals.unknownMessages += gaps;
    totals.sentBytes += bytes;
    const dayStart = startedAt - startedAt % 86400000;
    const day = days.get(dayStart) ?? {dayStart,runs:0,completeRuns:0,reviewBytes:0,sentBytes:0};
    day.runs++;
    if (complete) day.completeRuns++;
    day.sentBytes += bytes;
    days.set(dayStart,day);
    for (const row of local.values()) {
      const acc = tools.get(row.name) ?? tool(row.name);
      acc.runs++;
      for (const k of ["calls","repeatedCalls","outputs","preparedBytes","sentBytes","sentCopies",
        "firstSeenBytes","carriedBytes","duplicateBytes"] as const) acc[k] += row[k];
      const review = complete ? row.carriedBytes + row.duplicateBytes : 0;
      if (review) acc.affectedRuns++;
      if (complete) {
        const values = amounts.get(row.name) ?? [];
        values.push(review);
        samples++;
        amounts.set(row.name,values);
        acc.reviewDuplicateBytes += row.duplicateBytes;
      }
      day.reviewBytes += review;
      acc.reviewBytes += review;
      totals.reviewBytes += review;
      tools.set(row.name,acc);
    }
    return true;
  }

  function summary() {
    const rows = Array.from(tools.values(),row=>{
      const profile = repetitionProfile(amounts.get(row.name) ?? [], row.affectedRuns, row.reviewBytes);
      const advice = nextStep(profile.pattern,row.reviewBytes-row.reviewDuplicateBytes,
        row.reviewDuplicateBytes,row.repeatedCalls);
      return {...row,profile,...advice,fields:fields.list(row.name)};
    }).sort((a,b)=>
      b.reviewBytes-a.reviewBytes || b.sentBytes-a.sentBytes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {version:1 as const, scope:scope ? {...scope} : null, filter:{...query},
      firstStartedAt:first, lastStartedAt:last, ...totals, tools:rows,
      days:Array.from(days.values(),d=>({...d})).sort((a,b)=>a.dayStart-b.dayStart)};
  }
  return {add, summary};
}

export type ContextSummary = ReturnType<ReturnType<typeof createContextAnalyzer>["summary"]>;

export function analyzeContext(records: Iterable<ContextRecord>, filter?: ContextFilter) {
  const collector = createContextAnalyzer(filter);
  for (const record of records) collector.add(record);
  return collector.summary();
}
