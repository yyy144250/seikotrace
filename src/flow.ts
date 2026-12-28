import { createHmac, randomBytes } from "node:crypto";
import type { FieldSize, fieldSampler } from "./fields.js";

export interface ToolContent { ref: string; text: string }
interface Captured { key: string; source: Source; content: string }

export interface Source {
  toolId: string;
  name: string;
  bytes: number;
  preparedCopies: number;
  preparedRequests: number;
  preparedBytes: number;
  sentCopies: number;
  sentRequests: number;
  sentBytes: number;
  fields?: FieldSize[];
}

export interface FlowEvent {
  stage: "prepared" | "sent";
  /** Present only when directly observed by a model callback. */
  modelId?: string;
  httpStatus?: number;
  requestIndex?: number;
  /** One entry per exact copy, including duplicates in the same request. */
  toolIds: string[];
  unknown: number;
}

export interface Flow {
  version: 1;
  /** Recognized model requests only. A returned HTTP error is still a return. */
  transport?: {attempts: number; returned: number; errors: number};
  localHits?: number;
  sources: Source[];
  events: FlowEvent[];
  dropped: number;
}

const MAX_BYTES = 2 * 1024 * 1024;

function fits(value: string) {
  return typeof value === "string" && value.length <= MAX_BYTES && Buffer.byteLength(value) <= MAX_BYTES;
}

// One key per operation. Neither external IDs nor fingerprints cross the report boundary.
export class ContextFlow {
  constructor(private readonly sample?: ReturnType<typeof fieldSampler>) {}
  private key = randomBytes(32);
  private byRef = new Map<string, {source: Source; content: string} | null>();
  private repeated = new Set<string>();
  private value: Flow = {version: 1, sources: [], events: [], dropped: 0};
  private closed = false;
  private inflight = 0;
  private requests = 0;

  localHit() {
    if (!this.closed) this.value.localHits = (this.value.localHits ?? 0) + 1;
  }

  dispatch() {
    if (this.closed) return;
    const counts = this.value.transport ??= {attempts:0, returned:0, errors:0};
    counts.attempts++;
    return (status: number) => {
      if (this.closed || !Number.isInteger(status) || status < 100 || status > 599) return;
      counts.returned++;
      if (status < 200 || status >= 300) counts.errors++;
    };
  }

  private hash(value: string) {
    return createHmac("sha256", this.key).update(value).digest("hex");
  }

  repeatedInput(name: string, input: string): boolean | undefined {
    if (this.closed || !fits(input)) return;
    const id = this.hash(name + "\0" + input);
    const repeated = this.repeated.has(id);
    this.repeated.add(id);
    return repeated;
  }

  drop() {
    if (!this.closed) this.value.dropped++;
  }

  capture(toolId: string, name: string, ref: string, text: string): Captured | undefined {
    if (this.closed) return;
    if (typeof ref !== "string" || ref.length > 512 || !ref.trim() || !fits(text)) {
      this.drop();
      return;
    }
    const key = this.hash(ref);
    const source: Source = {toolId, name, bytes: Buffer.byteLength(text),
      preparedCopies: 0, preparedRequests: 0, preparedBytes: 0,
      sentCopies: 0, sentRequests: 0, sentBytes: 0};
    const fields = this.sample?.(name, text);
    if (fields) source.fields = fields;
    return {key, source, content: this.hash(text)};
  }

  commit(item: Captured) {
    if (this.closed) return;
    if (this.byRef.has(item.key)) {
      this.byRef.set(item.key, null);
      return this.drop();
    }
    this.byRef.set(item.key, {source:item.source, content:item.content});
    this.value.sources.push(item.source);
  }

  observe(stage: FlowEvent["stage"], items: readonly ToolContent[], unknown: number, modelId?: string) {
    const complete = this.begin(stage, items, unknown, modelId);
    complete?.();
  }

  // Match at dispatch, not when a later request completes. The completion
  // callback retains only already matched sources, not user input.
  begin(stage: FlowEvent["stage"], items: readonly ToolContent[], unknown: number, modelId?: string) {
    if (this.closed) return;
    if (this.value.events.length + this.inflight >= 512 || !Array.isArray(items) || items.length > 256) {
      this.drop();
      return;
    }
    const event: FlowEvent = {stage, toolIds: [], unknown};
    if (modelId) event.modelId = modelId;
    if (stage === "sent") event.requestIndex = this.value.transport?.attempts ?? ++this.requests;
    const matches: Source[] = [];
    for (const item of items) {
      const match = typeof item?.ref === "string" && item.ref.length <= 512 && this.byRef.get(this.hash(item.ref));
      // A summary, missing ID or foreign conversation is never attached by content alone.
      if (!match || !fits(item.text) || match.content !== this.hash(item.text)) {
        event.unknown++;
        continue;
      }
      matches.push(match.source);
    }
    this.inflight++;
    let finished = false;
    return (status?: number) => {
      if (finished || this.closed) return;
      finished = true;
      this.inflight--;
      if (stage === "sent") {
        if (!status || !Number.isInteger(status) || status < 100 || status > 599) return this.drop();
        event.httpStatus = status;
      }
      const seen = new Set<string>();
      for (const source of matches) {
        event.toolIds.push(source.toolId);
        source[stage === "sent" ? "sentCopies" : "preparedCopies"]++;
        source[stage === "sent" ? "sentBytes" : "preparedBytes"] += source.bytes;
        if (!seen.has(source.toolId)) source[stage === "sent" ? "sentRequests" : "preparedRequests"]++;
        seen.add(source.toolId);
      }
      this.value.events.push(event);
    };
  }

  close() {
    this.value.dropped += this.inflight;
    this.closed = true;
    this.key.fill(0);
    this.byRef.clear();
    this.repeated.clear();
    return this.value;
  }
}

export function transportGap(flow: Flow, modelCalls: number, modelErrors: number) {
  const t = flow.transport;
  return !!t && (t.attempts !== t.returned || t.errors > modelErrors ||
    t.attempts !== modelCalls - (flow.localHits ?? 0));
}
