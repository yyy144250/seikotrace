import { transportGap } from "./coverage.js";
import type { Flow, FlowEvent, Source } from "./flow.js";
import { validKey, type Run } from "./wire.js";

const MAX_BYTES = 2 * 1024 * 1024;
const counts = ["preparedCopies", "preparedRequests", "preparedBytes",
  "sentCopies", "sentRequests", "sentBytes"] as const;

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid SeikoTrace flow");
}

// Read only data properties. In particular, validation must not call getters,
// accept inherited counters, or retain a caller-owned array in the result.
function property(value: object, key: PropertyKey): unknown {
  const entry = Object.getOwnPropertyDescriptor(value, key);
  check(entry?.enumerable && "value" in entry && entry.value !== undefined);
  return entry.value;
}

function record(value: unknown, allowed: string): Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value)));
  const keys = allowed.split(" ");
  const out = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    check(typeof key === "string" && keys.includes(key));
    out[key] = property(value, key);
  }
  return out;
}

function list(value: unknown, max: number): unknown[] {
  check(Array.isArray(value) && value.length <= max && Reflect.ownKeys(value).length === value.length + 1);
  return Array.from({length:value.length}, (_, i) => property(value, i));
}

function count(n: unknown, max = 1e9): number {
  check(typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= max);
  return n;
}

function label(name: unknown): name is string {
  return typeof name === "string" && validKey(name)
    && name !== "prototype" && !Object.hasOwn(Object.prototype, name);
}

function readFields(value: unknown, source: Source, sampled: Map<string, Set<string>>) {
  check(label(source.name));
  const allowed = sampled.get(source.name) ?? new Set<string>();
  sampled.set(source.name, allowed);
  const seen = new Set<string>();
  const items = list(value, 32);
  check(items.length && sampled.size <= 32);
  let minimum = 2 + items.length - 1; // braces and commas
  source.fields = items.map(item => {
    const {name, bytes} = record(item, "name bytes");
    check(label(name) && !seen.has(name));
    seen.add(name);
    allowed.add(name);
    // A compact JSON number can expand (1e20 becomes 21 digits). Even for
    // these numbers a sixfold expansion bounds the size of the compact value.
    const size = count(bytes, MAX_BYTES * 6);
    check(size > 0 && allowed.size <= 32);
    minimum += name.length + 3 + Math.ceil(size / 6);
    return {name, bytes:size};
  });
  check(minimum <= source.bytes);
}

function readFlow(value: unknown, run: Run): Flow {
  const raw = record(value, "version dropped localHits transport sources events");
  check(raw.version === 1);
  const flow: Flow = {version:1, dropped:count(raw.dropped), sources:[], events:[]};
  const spans = new Map(run.spans.map(span => [span.id, span]));
  const models = run.spans.filter(s => s.kind === "model");
  if (raw.localHits !== undefined) {
    const possible = models.filter(s => s.status === "ok" && s.usage?.input === 0 && s.usage.output === 0);
    flow.localHits = count(raw.localHits, possible.length);
  }

  const sampled = new Map<string, Set<string>>();
  const sources = new Map<string, Source>();
  const originals = list(raw.sources, run.spans.length).map(item => {
    const row = record(item, "toolId name bytes fields " + counts.join(" "));
    check(typeof row.toolId === "string" && !sources.has(row.toolId));
    const tool = spans.get(row.toolId);
    check(tool?.kind === "tool" && tool.status === "ok" && tool.name === row.name
      && tool.outputBytes === count(row.bytes, MAX_BYTES));
    const source: Source = {toolId:tool.id, name:tool.name, bytes:tool.outputBytes,
      preparedCopies:0, preparedRequests:0, preparedBytes:0, sentCopies:0, sentRequests:0, sentBytes:0};
    if (row.fields !== undefined) readFields(row.fields, source, sampled);
    sources.set(tool.id, source);
    flow.sources.push(source);
    return row;
  });

  const sent = new Set<number>();
  let errors = 0;
  for (const item of list(raw.events, 512)) {
    const row = record(item, "stage modelId httpStatus requestIndex unknown toolIds");
    const stage = row.stage;
    check(stage === "prepared" || stage === "sent");
    const event: FlowEvent = {stage, unknown:count(row.unknown), toolIds:[]};
    if (stage === "prepared") {
      check(row.httpStatus === undefined && row.requestIndex === undefined
        && typeof row.modelId === "string" && spans.get(row.modelId)?.kind === "model");
      event.modelId = row.modelId;
    } else {
      const status = count(row.httpStatus, 599), index = count(row.requestIndex);
      check(row.modelId === undefined && status >= 100 && index > 0 && !sent.has(index));
      event.requestIndex = index;
      event.httpStatus = status;
      sent.add(index);
      if (status < 200 || status >= 300) errors++;
    }
    const seen = new Set<string>();
    let bytes = 0;
    for (const id of list(row.toolIds, 256)) {
      check(typeof id === "string");
      const source = sources.get(id);
      check(source);
      event.toolIds.push(id);
      bytes += source.bytes;
      source[`${stage}Copies`]++;
      source[`${stage}Bytes`] += source.bytes;
      if (!seen.has(id)) source[`${stage}Requests`]++;
      seen.add(id);
    }
    check(stage !== "sent" || bytes <= 4 * 1024 * 1024);
    flow.events.push(event);
  }
  flow.sources.forEach((source, i) => {
    for (const key of counts) check(source[key] === originals[i][key]);
  });

  // HTTP responses can finish out of order. Older v1 reports lack transport
  // counters. A hole in either format must have a corresponding dropped event.
  const last = Math.max(0, ...sent);
  check(last <= sent.size + flow.dropped);
  if (raw.transport !== undefined) {
    const t = record(raw.transport, "attempts returned errors");
    const attempts = count(t.attempts), returned = count(t.returned, attempts);
    flow.transport = {attempts, returned, errors:count(t.errors, returned)};
    check(attempts > 0 && last <= attempts && attempts - sent.size <= flow.dropped
      && errors <= flow.transport.errors && sent.size - errors <= returned - flow.transport.errors);
    check(!transportGap(flow, models.length, models.filter(s => s.status === "error").length) || run.dropped);
  }
  return flow;
}

/** Validate a v1 flow against a run already reconstructed by parseRun. */
export function parseFlow(value: unknown, run: Run): Flow {
  try {
    return readFlow(value, run);
  } catch {
    // Reflective operations on hostile objects may throw arbitrary exceptions.
    throw new TypeError("Invalid SeikoTrace flow");
  }
}
