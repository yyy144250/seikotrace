import { randomBytes } from "node:crypto";
import { counters, validKey, validName, validStatus } from "./wire.js";
import type { Model, Run, Span, Status, Usage } from "./wire.js";

const MAX_MS = 86_400_000;

export class Recorder {
  readonly run: Run;
  private readonly started = performance.now();
  private readonly pending = new Map<string, Span>();
  private closed = false;

  constructor(app: string, environment: string, name: string) {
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

  end(id: string, status: Status, usage?: Usage) {
    const span = this.pending.get(id);
    if (!span) return;
    if (usage) this.usage(id, usage);
    span.durationMs = this.elapsed() - span.startMs;
    span.status = validStatus(status) ? status : "unknown";
    this.pending.delete(id);
  }

  close() {
    // Detached work must not mutate a report after the business operation returns.
    for (const id of this.pending.keys()) {
      this.drop();
      this.end(id, "unknown");
    }
    this.run.durationMs = this.elapsed();
    if (this.run.durationMs === MAX_MS) this.drop();
    this.closed = true;
    return this.run;
  }
}
