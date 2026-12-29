import {AsyncLocalStorage} from "node:async_hooks";
import {setTimeout as sleep} from "node:timers/promises";
import {parseContextRecord, type ContextRecord} from "./context-record.js";
import type {Report} from "./tracer.js";

const MiB = 1024 * 1024;
const hooks = new WeakSet<Function>();

/** Only our own synchronous, snapshotting hooks can bypass the async callback limit. */
export function isBatchHook(hook: Function) { return hooks.has(hook); }

/** Signal a transient failure only when replaying the same batch is safe. */
export class RetryableExportError extends Error {}

export interface BatchOptions {
  maxRecords?: number;
  /** Compact UTF-8 record bytes, including records being written or retried. */
  maxBytes?: number;
  batchSize?: number;
  /** Compact UTF-8 array bytes, including brackets and commas. */
  batchBytes?: number;
  intervalMs?: number;
  maxRetries?: number;
  retryMs?: number;
}

type Write = (records: readonly ContextRecord[]) => Promise<number | void>;
type Entry = {json: string; bytes: number; due: number};

function check(n: number, min: number, max: number) {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new TypeError("Invalid batch exporter option");
}

/** One FIFO writer. An acknowledgement covers the entire batch, including exact duplicates. */
export function createBatchExporter(appendMany: Write, {
  maxRecords = 1024, maxBytes = 8 * MiB, batchSize = 64, batchBytes = 4 * MiB + 2,
  intervalMs = 1000, maxRetries = 3, retryMs = 100,
}: BatchOptions = {}) {
  if (typeof appendMany !== "function") throw new TypeError("Invalid batch writer");
  check(maxRecords, 1, 65536);
  check(maxBytes, 1, 256 * MiB);
  check(batchSize, 1, 256);
  check(batchBytes, 3, 32 * MiB);
  check(intervalMs, 1, 60000);
  check(maxRetries, 0, 10);
  check(retryMs, 1, 60000);

  const queue: Entry[] = [];
  const totals = {accepted:0, delivered:0, failed:0, overflow:0, invalid:0, rejectedClosed:0, retries:0, timeouts:0};
  const waiters = new Set<() => void>();
  // Schedule work outside callers' request-local async contexts.
  const schedule = AsyncLocalStorage.bind(wake);
  let pendingBytes = 0, inFlight = 0, flushThrough = 0;
  let closed = false, scheduled = false;
  let timer: NodeJS.Timeout | undefined;

  function stats() { return {...totals, pending:queue.length, pendingBytes, inFlight}; }
  function settled() { return totals.delivered + totals.failed; }

  function submit(record: ContextRecord): boolean {
    if (closed) { totals.rejectedClosed++; return false; }
    if (queue.length >= maxRecords) { totals.overflow++; return false; }
    let json: string;
    try { json = JSON.stringify(parseContextRecord(record)); }
    catch { totals.invalid++; return false; }
    const bytes = Buffer.byteLength(json);
    if (bytes > 4 * MiB || bytes + 2 > batchBytes || pendingBytes + bytes > maxBytes) {
      totals.overflow++;
      return false;
    }
    queue.push({json, bytes, due:performance.now() + intervalMs});
    totals.accepted++;
    pendingBytes += bytes;
    schedule();
    return true;
  }

  function onRunEnd(report: Report) { submit({version:1, run:report.run, flow:report.flow}); }
  hooks.add(onRunEnd);

  function wake() {
    if (!queue.length || scheduled || inFlight) return;
    const delay = queue[0].due - performance.now();
    if (delay > 0 && settled() >= flushThrough && queue.length < batchSize &&
        pendingBytes + queue.length + 1 < batchBytes) {
      timer ??= setTimeout(() => { timer = undefined; wake(); }, Math.ceil(delay)).unref();
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    scheduled = true;
    setImmediate(send);
  }

  async function write(batch: Entry[]) {
    for (let attempt = 0; ; attempt++) {
      try {
        // Reparse on each attempt, even if the writer mutated its previous input.
        const inserted = await appendMany(batch.map(entry => JSON.parse(entry.json)));
        return inserted === undefined ||
          (Number.isSafeInteger(inserted) && inserted >= 0 && inserted <= batch.length);
      } catch (error) {
        if (attempt >= maxRetries || !(error instanceof RetryableExportError)) return false;
        await sleep(Math.min(60000, retryMs * 2 ** attempt), undefined, {ref:false});
        totals.retries++;
      }
    }
  }

  async function send() {
    scheduled = false;
    let bytes = 0;
    while (inFlight < queue.length && inFlight < batchSize) {
      const next = bytes + queue[inFlight].bytes;
      if (next + inFlight + 2 > batchBytes) break;
      bytes = next;
      inFlight++;
    }
    // Leave the active prefix charged against both budgets through all retries.
    const delivered = await write(queue.slice(0, inFlight)).catch(() => false);
    if (delivered) totals.delivered += inFlight;
    else totals.failed += inFlight;
    queue.splice(0, inFlight);
    pendingBytes -= bytes;
    inFlight = 0;
    for (const notify of waiters) notify();
    wake();
  }

  /** Wait for records accepted so far to settle. Inspect stats for losses.
   * A timeout bounds this wait only, never cancel or replay an outstanding write. */
  function flush(timeoutMs = 5000): Promise<boolean> {
    check(timeoutMs, 0, 2147483647);
    const target = totals.accepted;
    if (settled() >= target) return Promise.resolve(true);
    flushThrough = target;
    schedule();
    if (!timeoutMs) { totals.timeouts++; return Promise.resolve(false); }
    return new Promise(resolve => {
      function notify() {
        if (settled() < target) return;
        clearTimeout(timeout);
        waiters.delete(notify);
        resolve(true);
      }
      const timeout = setTimeout(() => {
        waiters.delete(notify);
        totals.timeouts++;
        resolve(false);
      }, timeoutMs);
      waiters.add(notify);
    });
  }

  function close(timeoutMs = 5000) {
    check(timeoutMs, 0, 2147483647);
    closed = true;
    return flush(timeoutMs);
  }

  return {onRunEnd, submit, flush, close, stats};
}
