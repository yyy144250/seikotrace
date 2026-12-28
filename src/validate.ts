import { validKey, validName, validStatus, type Run, type Span, type Status } from "./wire.js";

function requireField(condition: unknown): asserts condition {
  if (!condition) throw new TypeError("Invalid SeikoTrace run");
}
function fields(value: unknown, keys: string): asserts value is Record<string, unknown> {
  requireField(value && typeof value === "object" && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));
  const allowed = keys.split(" ");
  // A getter could change a label between validation and persistence.
  requireField(Reflect.ownKeys(value).every(k => {
    const d = Object.getOwnPropertyDescriptor(value,k);
    return typeof k === "string" && allowed.includes(k) && d?.enumerable && "value" in d;
  }));
}
function number(n: unknown, max: number): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max;
}
function label(v: unknown): v is string {
  return typeof v === "string" && validName(v);
}
function key(v: unknown): v is string {
  return typeof v === "string" && validKey(v);
}
function status(v: unknown): v is Status {
  return typeof v === "string" && validStatus(v as Status);
}
function id(v: unknown, size: number): v is string {
  return typeof v === "string" && v.length === size && /^[a-f0-9]+$/.test(v) && !/^0+$/.test(v);
}

function readSpan(s: unknown, duration: number, requests: Set<string>): Span {
  fields(s, "id parentId name kind status startMs durationMs provider model requestId usage repeated outputBytes");
  requireField(id(s.id,16) && label(s.name) && status(s.status)
    && (s.kind === "model" || s.kind === "tool" || s.kind === "step")
    && number(s.startMs,duration) && number(s.durationMs,duration-s.startMs));
  const out: Span = {id:s.id, name:s.name, kind:s.kind, status:s.status, startMs:s.startMs, durationMs:s.durationMs};
  if (s.parentId !== undefined) {
    requireField(id(s.parentId,16));
    out.parentId = s.parentId;
  }
  if (s.repeated !== undefined) {
    requireField(s.kind === "tool" && typeof s.repeated === "boolean");
    out.repeated = s.repeated;
  }
  if (s.outputBytes !== undefined) {
    requireField(s.kind === "tool" && number(s.outputBytes,1e9));
    out.outputBytes = s.outputBytes;
  }
  if (s.kind !== "model") {
    requireField([s.provider,s.model,s.usage,s.requestId].every(v => v === undefined));
    return out;
  }
  requireField(key(s.provider) && label(s.model));
  out.provider = s.provider;
  out.model = s.model;
  if (s.requestId !== undefined) {
    requireField(typeof s.requestId === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(s.requestId)
      && !requests.has(s.requestId));
    requests.add(s.requestId);
    out.requestId = s.requestId;
  }
  const u = s.usage;
  if (u !== undefined) {
    fields(u, "input output cached reasoning");
    requireField(number(u.input,1e9) && number(u.output,1e9));
    out.usage = {input:u.input, output:u.output};
    if (u.cached !== undefined) {
      requireField(number(u.cached,u.input));
      out.usage.cached = u.cached;
    }
    if (u.reasoning !== undefined) {
      requireField(number(u.reasoning,u.output));
      out.usage.reasoning = u.reasoning;
    }
  }
  return out;
}

// Reconstruct a plain value even when the caller supplies mutable objects.
export function parseRun(value: unknown): Run {
  fields(value,"version app environment traceId name status startedAt durationMs spans dropped");
  requireField(value.version === 1 && key(value.app) && key(value.environment) && label(value.name)
    && id(value.traceId,32) && status(value.status) && number(value.startedAt,Number.MAX_SAFE_INTEGER)
    && number(value.durationMs,86_400_000) && Array.isArray(value.spans) && value.spans.length <= 256);
  const run: Run = {version:1, app:value.app, environment:value.environment, traceId:value.traceId,
    name:value.name, status:value.status, startedAt:value.startedAt, durationMs:value.durationMs, spans:[]};
  if (value.dropped !== undefined) {
    requireField(number(value.dropped,1e9));
    run.dropped = value.dropped;
  }
  const parents = new Map<string,string|undefined>();
  const requests = new Set<string>();
  for (const raw of value.spans) {
    const span = readSpan(raw,run.durationMs,requests);
    requireField(!parents.has(span.id));
    parents.set(span.id, span.parentId);
    run.spans.push(span);
  }
  const done = new Set<string>();
  for (const root of parents.keys()) {
    const path = new Set<string>();
    let current: string | undefined = root;
    while (current && !done.has(current)) {
      requireField(parents.has(current) && !path.has(current));
      path.add(current);
      current = parents.get(current);
    }
    for (const part of path) done.add(part);
  }
  return run;
}
