import { validKey, validName } from "./wire.js";
import type { Model, Run, Span, Usage } from "./wire.js";

/** USD per million tokens, up to six decimal places. */
export interface Rate extends Model {
  input: number;
  cached: number;
  output: number;
}

export interface Totals {
  modelCalls: number;
  modelErrors: number;
  metered: number;
  priced: number;
  /** Metered calls without a matching rate or without a required cache split. */
  missingRate: number;
  missingCache: number;
  input: number;
  output: number;
  cached: number;
  reasoning: number;
  cacheReports: number;
  reasoningReports: number;
  /** Subtotal of priced calls only. Null if none could be priced. */
  costUsd: number | null;
  coverage: "full" | "partial" | "unknown";
}

export interface Metrics extends Totals {
  runs: number;
  ok: number;
  error: number;
  canceled: number;
  unknown: number;
  toolCalls: number;
  dropped: number;
  durationMs: number;
  /** Cost of all attempts divided by successful business runs. */
  perSuccessUsd: number | null;
  models: (Model & Totals)[];
  stages: ({kind: Span["kind"]; name: string} & Totals)[];
}

interface Units {
  input: bigint;
  cached: bigint;
  output: bigint;
}

// One microdollar per million corresponds to one trillionth of a dollar per token.
// Reject unsupported precision instead of silently rounding a tiny price to zero.
function units(value: number): bigint {
  if (Number.isFinite(value) && value >= 0 && value <= 1e6) {
    const integer = Math.round(value * 1e6);
    if (integer / 1e6 === value) return BigInt(integer);
  }
  throw new RangeError("Expected USD per million in [0, 1000000] with at most six decimal places");
}

function indexRates(rates: readonly Rate[]) {
  if (!Array.isArray(rates)) throw new TypeError("Expected an array of rates");
  const table = new Map<string, Units>();
  for (const rate of rates) {
    if (!rate || !validKey(rate.provider) || !validName(rate.model)) throw new TypeError("Invalid rate identity");
    const key = JSON.stringify([rate.provider, rate.model]);
    if (table.has(key)) throw new TypeError("Duplicate provider and model in rates");
    table.set(key, {input: units(rate.input), cached: units(rate.cached), output: units(rate.output)});
  }
  return table;
}

export function validateRates(rates: readonly Rate[]): void {
  indexRates(rates);
}

function count(n: number, max = 1e9) {
  return Number.isInteger(n) && n >= 0 && n <= max;
}

function validUsage(u: Usage | undefined): u is Usage {
  return !!u && count(u.input) && count(u.output) &&
    (u.cached === undefined || count(u.cached, u.input)) &&
    (u.reasoning === undefined || count(u.reasoning, u.output));
}

function price(u: Usage, rate: Units) {
  if (u.input > 0 && u.cached === undefined && rate.input !== rate.cached) return null;
  const cache = u.cached ?? 0;
  // Cached input and reasoning output are subsets of the two token totals.
  const uncached = BigInt(u.input - cache) * rate.input;
  const cached = BigInt(cache) * rate.cached;
  const output = BigInt(u.output) * rate.output;
  return {uncached,cached,output,total:uncached+cached+output};
}

// Convert once at the JSON-facing boundary, even for sums beyond MAX_SAFE_INTEGER.
export function dollars(amount: bigint): number {
  return Number(`${amount}e-12`);
}

export function estimate(span: Span, rates: readonly Rate[]): number | null {
  const rate = indexRates(rates).get(JSON.stringify([span.provider, span.model]));
  if (span.kind !== "model" || !rate || !validUsage(span.usage)) return null;
  const amount = price(span.usage, rate);
  return amount === null ? null : dollars(amount.total);
}

function sum(a: number, b: number) {
  const result = a + b;
  if (!Number.isSafeInteger(result) || b < 0) throw new RangeError("Invalid or overflowing trace counter");
  return result;
}

class Accumulator {
  private amount = 0n;
  private counts = {
    modelCalls: 0, modelErrors: 0, metered: 0, priced: 0, missingRate: 0, missingCache: 0,
    input: 0, output: 0, cached: 0, reasoning: 0, cacheReports: 0, reasoningReports: 0
  };

  add(span: Span, usage: Usage | undefined, rate: Units | undefined, amount: bigint | null) {
    const c = this.counts;
    c.modelCalls++;
    if (span.status === "error") c.modelErrors++;
    if (!usage) return;
    c.metered++;
    c.input = sum(c.input, usage.input);
    c.output = sum(c.output, usage.output);
    if (usage.cached !== undefined) {
      c.cached += usage.cached;
      c.cacheReports++;
    }
    if (usage.reasoning !== undefined) {
      c.reasoning += usage.reasoning;
      c.reasoningReports++;
    }
    if (!rate) c.missingRate++;
    else if (amount === null) c.missingCache++;
    else {
      c.priced++;
      this.amount += amount;
    }
  }

  totals(dropped: number): Totals {
    const c = this.counts;
    return {
      ...c, costUsd: c.priced ? dollars(this.amount) : null,
      coverage: !c.priced ? "unknown" : dropped || c.modelCalls !== c.priced ? "partial" : "full"
    };
  }
}

class Groups<T extends object> {
  private rows = new Map<string, {label: T; acc: Accumulator}>();

  get(key: string, label: T) {
    let row = this.rows.get(key);
    if (!row) {
      row = {label, acc: new Accumulator()};
      this.rows.set(key, row);
    }
    return row.acc;
  }

  list(dropped: number) {
    return Array.from(this.rows.values(), ({label, acc}) => ({...label, ...acc.totals(dropped)}))
      .sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1));
  }
}

// Internal observer for exact attribution before rounding to dollar amounts.
type Observe = (model:Model, stage:Pick<Span,"kind"|"name">, charge:NonNullable<ReturnType<typeof price>>) => void;
export function summarize(runs: readonly Run[], rates: readonly Rate[] = [], observe?: Observe): Metrics {
  const table = indexRates(rates);
  const all = new Accumulator();
  const models = new Groups<Model>();
  const stages = new Groups<Pick<Span, "kind" | "name">>();
  const outcomes = {ok: 0, error: 0, canceled: 0, unknown: 0};
  let toolCalls = 0, dropped = 0, durationMs = 0;

  for (const run of runs) {
    if (run.status === "ok" || run.status === "error" || run.status === "canceled") outcomes[run.status]++;
    else outcomes.unknown++;
    dropped = sum(dropped, run.dropped ?? 0);
    durationMs = sum(durationMs, run.durationMs);
    const parents = new Map(run.spans.map(span => [span.id, span]));
    for (const span of run.spans) {
      if (span.kind === "tool") toolCalls++;
      if (span.kind !== "model") continue;
      const provider = span.provider ?? "", model = span.model ?? "";
      const key = JSON.stringify([provider, model]);
      const rate = table.get(key);
      const usage = validUsage(span.usage) ? span.usage : undefined;
      const charge = usage && rate ? price(usage, rate) : null;
      const amount = charge?.total ?? null;
      // Charge exactly one stage, even with nested steps or out-of-order spans.
      const {kind, name} = (span.parentId && parents.get(span.parentId)) || span;
      if (charge) observe?.({provider,model},{kind,name},charge);
      all.add(span, usage, rate, amount);
      models.get(key, {provider, model}).add(span, usage, rate, amount);
      stages.get(JSON.stringify([kind, name]), {kind, name}).add(span, usage, rate, amount);
    }
  }

  const totals = all.totals(dropped);
  const perSuccessUsd = outcomes.ok && !outcomes.unknown && totals.coverage === "full" && totals.costUsd !== null
    ? totals.costUsd / outcomes.ok : null;
  return {
    ...totals, ...outcomes, runs: runs.length, toolCalls, dropped, durationMs, perSuccessUsd,
    models: models.list(dropped), stages: stages.list(dropped)
  };
}
