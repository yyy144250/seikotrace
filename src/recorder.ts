import { transportGap } from "./coverage.js";
import { randomBytes } from "node:crypto";
import { ContextFlow, type Flow, type ToolContent } from "./flow.js";
import type { fieldSampler } from "./fields.js";
import { counters, validKey, validName, validStatus } from "./wire.js";
import type { Model, Run, Span, Status, Usage } from "./wire.js";

const MAX_MS = 86_400_000;

export class Recorder {
  readonly run: Run;
  readonly flow: ContextFlow;
  private readonly results = new Map<string, ReturnType<ContextFlow["capture"]>>();
  private readonly started = performance.now();
  private readonly pending = new Map<string, Span>();
  private closed = false;

  constructor(app: string, environment: string, name: string, sample?: ReturnType<typeof fieldSampler>) {
    this.flow = new ContextFlow(sample);
    if (!validName(name)) throw new TypeError("Expected a static operation label");
    this.run = {version: 1, app, environment, name, traceId: randomBytes(16).toString("hex"),
      status: "unknown", startedAt: Date.now(), durationMs: 0, spans: []};
  }

  private elapsed() {
    return Math.min(MAX_MS, Math.max(0, Math.floor(performance.now() - this.started)));
  }

  drop() {
    if (!this.closed) this.run.dropped = Math.min((this.run.dropped ?? 0) + 1, 1e9);
  }

  localHit() {
    this.flow.localHit();
  }

  status(value: Status) {
    if (!this.closed && validStatus(value)) this.run.status = value;
  }

  start(kind: Span["kind"], name: string, parent?: string, model?: Model): string | undefined {
    if (this.closed) return;
    if (this.run.spans.length >= 256 || !validName(name) ||
        (kind === "model" && (!model || !validName(model.model) || !validKey(model.provider)))) {
      this.drop();
      return;
    }
    const id = randomBytes(8).toString("hex");
    const span: Span = {id, kind, name, status: "unknown", startMs: this.elapsed(), durationMs: 0};
    if (parent && this.pending.has(parent)) span.parentId = parent;
    if (kind === "model" && model) {
      span.provider = model.provider;
      span.model = model.model;
    }
    this.pending.set(id, span);
    this.run.spans.push(span);
    return id;
  }

  usage(id: string, value: Usage) {
    const span = this.pending.get(id);
    if (span?.kind !== "model") return;
    const clean = value && counters(value);
    if (clean) span.usage = clean;
    else delete span.usage;
  }

  observeTool(id: string, input: string) {
    const tool = this.pending.get(id);
    if (tool?.kind === "tool") tool.repeated = this.flow.repeatedInput(tool.name, input);
  }

  observeToolOutput(id: string, bytes: number) {
    const tool = this.pending.get(id);
    if (tool?.kind === "tool" && Number.isInteger(bytes) && bytes >= 0 && bytes <= 1e9) tool.outputBytes = bytes;
  }

  toolResult(id: string, ref: string, text: string) {
    const tool = this.pending.get(id);
    if (tool?.kind !== "tool") return;
    const result = this.flow.capture(id, tool.name, ref, text);
    if (result) this.observeToolOutput(id, result.source.bytes);
    this.results.set(id, result);
  }

  prepared(id: string, items: readonly ToolContent[], unknown: number) {
    if (this.pending.get(id)?.kind === "model") this.flow.observe("prepared",items,unknown,id);
  }

  end(id: string, status: Status, usage?: Usage) {
    const span = this.pending.get(id);
    if (!span) return;
    if (usage) this.usage(id, usage);
    span.durationMs = this.elapsed() - span.startMs;
    span.status = validStatus(status) ? status : "unknown";
    const captured = this.results.get(id);
    this.results.delete(id);
    if (captured && span.status === "ok") this.flow.commit(captured);
    this.pending.delete(id);
  }

  close(flow: Flow) {
    // Detached work must not mutate a report after the business operation returns.
    for (const id of this.pending.keys()) {
      this.drop();
      this.end(id, "unknown");
    }
    this.run.durationMs = this.elapsed();
    const models = this.run.spans.filter(s=>s.kind === "model");
    // Carry gaps into Run so offline repricing cannot turn a retry into a saving.
    if (transportGap(flow, models.length, models.filter(s=>s.status==="error").length)) this.drop();
    if (this.run.durationMs === MAX_MS) this.drop();
    this.closed = true;
    return this.run;
  }
}
