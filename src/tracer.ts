import { isBatchHook } from "./batch.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { validateRates, type Metrics, type Rate } from "./cost.js";
import { summarize } from "./cohort.js";
import { Recorder } from "./recorder.js";
import { langchain, type LangChainOptions } from "./langchain.js";
import type { Flow, ToolContent } from "./flow.js";
import { observeFetch } from "./transport.js";
import { fieldSampler, type ToolFields } from "./fields.js";
import { insights, type Insight } from "./insights.js";
import { failure, validKey } from "./wire.js";
import type { Model, Run, Span, Status, Usage } from "./wire.js";

export interface Report {
  insights: Insight[];
  flow: Flow;
  run: Run;
  metrics: Metrics;
}

export interface Options {
  app: string;
  environment?: string;
  rates?: readonly Rate[];
  /** Opt in to compact JSON value sizes for static, non-sensitive field names. */
  toolFields?: ToolFields;
  /** Called with a detached copy, including on rejection. Never receives the business result. */
  onRunEnd?: (report: Report) => void | Promise<void>;
}

export interface RunHandle {
  readonly traceId: string;
  setStatus(value: Status): void;
  langchain(options: LangChainOptions): ReturnType<typeof langchain>;
  fetch(base: typeof fetch): typeof fetch;
}

export interface ModelHandle {
  setUsage(usage: Usage): void;
  context(messages: readonly ToolContent[]): void;
}

export interface ToolHandle {
  input(serialized: string): void;
  output(item: ToolContent): void;
}

type Job<T, H> = (handle: H) => T | Promise<T>;
type Scope = {recorder: Recorder; parent?: string};

export function createTracer({app, environment = "default", rates = [], toolFields, onRunEnd}: Options) {
  const sample = fieldSampler(toolFields);
  if (!validKey(app) || !validKey(environment)) throw new TypeError("Invalid app or environment");
  const table = rates.map(({provider, model, input, output, cached}) => ({provider, model, input, output, cached}));
  validateRates(table);
  const scopes = new AsyncLocalStorage<Scope>();
  const exports = new Set<Promise<void>>();
  let lost = 0;

  function report(recorder: Recorder): Report {
    const flow = recorder.flow.close();
    const run = recorder.close(flow);
    const metrics = summarize([run], table);
    const result = {run, metrics, flow, insights: insights(run, metrics, flow)};
    if (onRunEnd) {
      if (isBatchHook(onRunEnd)) onRunEnd(result);
      else if (exports.size >= 64) lost++;
      else {
        const copy = structuredClone(result);
        const task = Promise.resolve().then(() => onRunEnd(copy))
          .then(() => {}, () => { lost++; }).finally(() => exports.delete(task));
        exports.add(task);
      }
    }
    return result;
  }

  async function run<T>(name: string, job: Job<T, RunHandle>) {
    const recorder = new Recorder(app, environment, name, sample);
    const handle: RunHandle = {
      traceId: recorder.run.traceId,
      setStatus: value => recorder.status(value),
      langchain: options => langchain(recorder, {provider: options.provider, model: options.model}),
      fetch: base => observeFetch(base, recorder.flow),
    };
    let value: T;
    try {
      value = await scopes.run({recorder}, job, handle);
    } catch (error) {
      recorder.status(failure(error));
      report(recorder);
      throw error;
    }
    return {value, report: report(recorder)};
  }

  async function record<T>(kind: Span["kind"], name: string, job: Job<T, ModelHandle & ToolHandle>, model?: Model) {
    const scope = scopes.getStore();
    const id = scope?.recorder.start(kind, name, scope.parent, model);
    if (!scope || !id) return job({setUsage() {}, context() {}, input() {}, output() {}});
    const {recorder} = scope;
    try {
      const value = await scopes.run({recorder, parent: id}, job, {
        setUsage: usage => recorder.usage(id, usage),
        context: items => recorder.prepared(id, items, 0),
        input: text => recorder.observeTool(id, text),
        output: item => recorder.toolResult(id, item?.ref, item?.text),
      });
      recorder.end(id, "ok");
      return value;
    } catch (error) {
      recorder.end(id, failure(error));
      throw error;
    }
  }

  return {
    run,
    step: <T>(name: string, job: () => T | Promise<T>) => record("step", name, job),
    tool: <T>(name: string, job: Job<T, ToolHandle>) => record("tool", name, job),
    model: <T>(name: string, model: Model, job: Job<T, ModelHandle>) => record("model", name, job, model),
    /** Wait for currently pending callbacks. The loss counter is cumulative. */
    async flush() {
      await Promise.all([...exports]);
      return {lost};
    },
  };
}
