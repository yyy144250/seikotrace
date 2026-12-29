import type { ContextCase } from "./context-comparison.js";
import { parseContextRecord, type ContextRecord } from "./context-record.js";
import { parseUniqueJSON } from "./json.js";
import { validKey } from "./wire.js";

function check(ok:unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid case manifest or records");
}

function property(row:object, key:string|number) {
  const entry = Object.getOwnPropertyDescriptor(row,key);
  check(entry?.enumerable && "value" in entry && typeof entry.value==="string");
  return entry.value as string;
}

export function validCaseId(value:unknown):value is string {
  return typeof value==="string" && validKey(value) &&
    !/[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.test(value);
}

function rows(value:unknown) {
  if (typeof value==="string") {
    check(value.length<=1048576 && new TextEncoder().encode(value).length<=1048576);
    try { value = parseUniqueJSON(value); }
    catch { throw new TypeError("Invalid case JSON"); }
  }
  check(Array.isArray(value) && value.length>0 && value.length<=500 &&
    Reflect.ownKeys(value).length===value.length+1);
  const names = new Set<string>();
  return Array.from({length:value.length},(_,i)=>{
    const row = Object.getOwnPropertyDescriptor(value,i)?.value;
    check(row && typeof row==="object" && [null,Object.prototype].includes(Object.getPrototypeOf(row)));
    const keys = Reflect.ownKeys(row);
    check(keys.every(k=>typeof k==="string" && ["caseId","baseline","optimized","clipped"].includes(k)));
    const caseId = property(row,"caseId");
    check(validCaseId(caseId) && !names.has(caseId));
    names.add(caseId);
    return {caseId,baseline:property(row,"baseline"),optimized:property(row,"optimized"),
      clipped:keys.includes("clipped") ? property(row,"clipped") : undefined};
  });
}

/** Resolve business labels explicitly. Raw JSON text also checks for duplicate keys.
 * Check every referenced ID, including optional alternatives, before selecting a subset. */
export function pairCases(records:readonly ContextRecord[], manifest:unknown,
                          candidate:"optimized"|"clipped"="optimized") {
  check(candidate==="optimized" || candidate==="clipped");
  const entries = rows(manifest);
  check(Array.isArray(records) && records.length<=10000);
  const index = new Map<string,ContextRecord>(), requests = new Set<string>();
  for (const raw of records) {
    const record = parseContextRecord(raw);
    check(!index.has(record.run.traceId));
    index.set(record.run.traceId,record);
    for (const {requestId} of record.run.spans) {
      if (!requestId) continue;
      check(!requests.has(requestId));
      requests.add(requestId);
    }
  }

  let scope: string | undefined;
  function take(traceId:string) {
    const record = index.get(traceId);
    check(record && index.delete(traceId));
    const {app,environment,name} = record.run;
    const key = JSON.stringify([app,environment,name]);
    scope ??= key;
    check(key===scope);
    return record;
  }
  const before:ContextCase[] = [], after:ContextCase[] = [];
  for (const row of entries) {
    const baseline = take(row.baseline), optimized = take(row.optimized);
    const clipped = row.clipped===undefined ? undefined : take(row.clipped);
    const record = candidate==="optimized" ? optimized : clipped;
    if (!record) continue;
    before.push({caseId:row.caseId,record:baseline});
    after.push({caseId:row.caseId,record});
  }
  check(before.length>0);
  return {before,after};
}
