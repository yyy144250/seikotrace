import {validKey, validName} from "./wire.js";

const counters = ["from", "until", "runs", "ok", "error", "canceled", "unknown",
  "modelCalls", "metered", "input", "output", "cached", "cacheReports", "priced", "dropped"] as const;

export interface SummaryWindow {from: number; until: number; step: number}
export interface SummaryScope {app: string; environment: string; name: string}
export type SummaryBucket = Record<typeof counters[number], number> & {costUsd: number | null};
export interface Summary {scope: SummaryScope; buckets: SummaryBucket[]}

export class PostgresReadLimitError extends Error {
  constructor() { super("PostgreSQL read limit exceeded"); }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid SeikoTrace summary");
}

export function validateWindow({from, until, step}: SummaryWindow) {
  check(Number.isSafeInteger(from) && from >= 0 && Number.isSafeInteger(until) && until > from &&
    Number.isSafeInteger(step) && step > 0 && Math.floor((until - 1) / step) - Math.floor(from / step) < 1000);
}

// Rebuild from data properties only. Never send custom fields, getters or toJSON hooks to the UI.
function property(value: object, key: PropertyKey) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  check(descriptor?.enumerable && "value" in descriptor);
  return descriptor.value;
}

function fields<T extends object>(value: unknown, keys: readonly (keyof T & string)[]): T {
  check(value && typeof value === "object" && !Array.isArray(value) &&
    [null, Object.prototype].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).length === keys.length);
  const result = {} as T;
  for (const key of keys) result[key] = property(value, key);
  return result;
}

/** Nonempty UTC buckets only. The two edge buckets are clipped to the exact query. */
export function parseSummary(value: unknown, query: SummaryWindow): Summary {
  try {
    validateWindow(query);
    const {from, until, step} = query;
    const raw = fields<Summary>(value, ["scope", "buckets"]);
    const scope = fields<SummaryScope>(raw.scope, ["app", "environment", "name"]);
    check(validKey(scope.app) && validKey(scope.environment) && validName(scope.name));
    check(Array.isArray(raw.buckets) && raw.buckets.length <= 1000 &&
      Reflect.ownKeys(raw.buckets).length === raw.buckets.length + 1);
    const buckets: SummaryBucket[] = [];
    let cursor = from;
    for (let i = 0; i < raw.buckets.length; i++) {
      const b = fields<SummaryBucket>(property(raw.buckets, i), [...counters, "costUsd"]);
      for (const k of counters) check(Number.isSafeInteger(b[k]) && b[k] >= 0);
      check(b.from >= cursor && b.from < until && (b.from === from || b.from % step === 0) &&
        b.until - b.from === Math.min(until - b.from, step - b.from % step));
      check(b.runs > 0 && b.ok + b.error + b.canceled + b.unknown === b.runs &&
        b.cacheReports <= b.metered && b.metered <= b.modelCalls && b.cached <= b.input &&
        b.priced <= b.metered && (b.priced ? b.costUsd !== null && Number.isFinite(b.costUsd) &&
          b.costUsd >= 0 : b.costUsd === null));
      buckets.push(b);
      cursor = b.until;
    }
    return {scope, buckets};
  } catch {
    throw new TypeError("Invalid SeikoTrace summary");
  }
}
