import {RetryableExportError} from "./batch.js";
import {fileURLToPath} from "node:url";
import {contextRecord, parseContextRecord, type ContextRecord} from "./context-record.js";
import {validateRates, type Rate} from "./cost.js";
import {PostgresReadLimitError, parseSummary, validateWindow, type SummaryScope, type SummaryWindow} from "./summary.js";
import type {Report} from "./tracer.js";
import {validKey, validName} from "./wire.js";

/** Apply explicitly using a migration role. Store construction does not execute SQL. */
export const postgresMigrationPath = fileURLToPath(new URL("./postgres.sql", import.meta.url));

/** Compatible with a caller-owned pg.Pool or pg.Client. */
export interface PostgresQuery {
  query(sql: string, values: unknown[]): Promise<{rows: Record<string, unknown>[]}>;
}

export interface PostgresScope extends SummaryScope {tenant: string}
const maxBytes = 32 * 1024 * 1024;

const ingest = "SELECT seikotrace.ingest($1::text,$2::jsonb) AS inserted";
const rollup = `SELECT bucket FROM seikotrace.summary(
  $1::text,$2::text,$3::text,$4::text,$5::bigint,$6::bigint,$7::bigint,$8::jsonb) AS bucket
  ORDER BY (bucket->>'from')::bigint`;

// pg buffers a query's rows. Bound the wire payload within one statement snapshot.
// Allow space for jsonb formatting, then enforce the exact compact JSONL budget below.
const detail = `SELECT CASE WHEN sum(octet_length(record::text) + 1)
  OVER (ORDER BY started_ms, trace_id ROWS UNBOUNDED PRECEDING) <= 50331648
  THEN record END AS record
  FROM seikotrace.runs
  WHERE tenant=$1 AND app=$2 AND environment=$3 AND operation=$4
    AND started_ms >= $5 AND started_ms < $6
  ORDER BY started_ms, trace_id LIMIT $7`;

// Replay only ingest, which checks existing trace IDs and their exact records.
// Cancellation, bad credentials, conflicts, and unknown failures are terminal.
const transient = new Set([
  "08000", "08001", "08003", "08006", "08007", "40001", "40P01", "53300", "55P03",
  "57P01", "57P02", "57P03", "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "EAI_AGAIN",
]);

function retryable(error: unknown) {
  try {
    if (error instanceof RetryableExportError) return true;
    const code = Object.getOwnPropertyDescriptor(error, "code")?.value;
    if (code === "ENOENT") return Object.getOwnPropertyDescriptor(error, "syscall")?.value === "connect";
    return typeof code === "string" && transient.has(code);
  } catch { return false; }
}

/** Bind one trusted scope for the lifetime of the callbacks, independently of HTTP input. */
export function createPostgresStore(pool: PostgresQuery, {tenant, app, environment, name}: PostgresScope) {
  if (typeof pool?.query !== "function" || !validKey(tenant) || !validKey(app) ||
      !validKey(environment) || !validName(name)) throw new TypeError("Invalid PostgreSQL store");
  const scope = {app, environment, name};
  const keys = [tenant, app, environment, name];

  async function query(sql: string, values: unknown[]) {
    try {
      const {rows} = await pool.query(sql, values);
      if (!Array.isArray(rows)) throw new Error();
      return rows;
    } catch (error) {
      // Driver errors may contain connection details, SQL parameters or record contents.
      if (sql === ingest && retryable(error)) throw new RetryableExportError("PostgreSQL query failed");
      throw new Error("PostgreSQL query failed");
    }
  }

  function validate(value: unknown) {
    const record = parseContextRecord(value);
    const run = record.run;
    if (run.app !== app || run.environment !== environment || run.name !== name)
      throw new TypeError("Invalid PostgreSQL record scope");
    return record;
  }

  async function appendMany(records: readonly ContextRecord[]) {
    if (!Array.isArray(records) || records.length > 256) throw new TypeError("Invalid PostgreSQL batch");
    if (!records.length) return 0;
    const batch: string[] = [];
    let bytes = 2; // JSON array brackets, plus a comma between records.
    for (let i = 0; i < records.length; i++) {
      const line = JSON.stringify(validate(records[i]));
      const size = Buffer.byteLength(line);
      bytes += size + (i ? 1 : 0);
      if (bytes > maxBytes) throw new RangeError("PostgreSQL batch too large");
      if (size > 4 * 1024 * 1024) throw new RangeError("PostgreSQL record too large");
      batch.push(line);
    }
    const rows = await query(ingest, [tenant, "[" + batch.join(",") + "]"]);
    const inserted = rows[0]?.inserted;
    if (rows.length !== 1 || typeof inserted !== "number" || !Number.isInteger(inserted) ||
        inserted < 0 || inserted > batch.length) throw new Error("Invalid PostgreSQL write result");
    return inserted;
  }

  /** Replay a journal snapshot without deleting it. Earlier batches stay committed on error. */
  async function replay(journal: {read(): AsyncIterable<ContextRecord>}) {
    let records = 0, inserted = 0, bytes = 2;
    let batch: ContextRecord[] = [];
    async function commit() {
      inserted += await appendMany(batch);
      records += batch.length;
      batch = [];
      bytes = 2;
    }
    for await (const value of journal.read()) {
      const record = validate(value);
      const size = Buffer.byteLength(JSON.stringify(record));
      if (batch.length && bytes + size + 1 > maxBytes) await commit();
      bytes += size + (batch.length ? 1 : 0);
      batch.push(record);
      if (batch.length === 256) await commit();
    }
    if (batch.length) await commit();
    return {records, inserted};
  }

  function append(record: ContextRecord) { return appendMany([record]); }
  async function onRunEnd(report: Report) { await append(contextRecord(report)); }

  async function read({from, until, limit}: {from: number; until: number; limit: number}) {
    if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(until) || until <= from ||
        !Number.isSafeInteger(limit) || limit < 1 || limit > 10001) throw new TypeError("Invalid PostgreSQL query");
    const rows = await query(detail, [...keys, from, until, limit]);
    if (rows.length > limit) throw new PostgresReadLimitError();
    let bytes = 0;
    return rows.map(row => {
      if (row.record === null) throw new PostgresReadLimitError();
      const record = validate(row.record);
      if (record.run.startedAt < from || record.run.startedAt >= until)
        throw new TypeError("Invalid PostgreSQL record time");
      bytes += Buffer.byteLength(JSON.stringify(record)) + 1;
      if (bytes > maxBytes) throw new PostgresReadLimitError();
      return record;
    });
  }

  async function summary({from, until, step, rates = []}: SummaryWindow & {rates?: readonly Rate[]}) {
    const window = {from, until, step};
    validateWindow(window);
    if (step % 300000 !== 0) throw new TypeError("Invalid PostgreSQL summary step");
    if (!Array.isArray(rates) || rates.some(rate => !rate || Object.keys(rate).length !== 5))
      throw new TypeError("Invalid PostgreSQL rates");
    const prices = rates.map(({provider, model, input, cached, output}) => ({provider, model, input, cached, output}));
    validateRates(prices);
    const rows = await query(rollup, [...keys, from, until, step, JSON.stringify(prices)]);
    return parseSummary({scope, buckets:rows.map(row => row.bucket)}, window);
  }

  return {append, appendMany, onRunEnd, read, summary, replay};
}
