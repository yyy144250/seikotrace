// Run only in a fresh pg_scratch.database() after installing the package and pg@8.
import assert from "node:assert/strict";
import {lstat} from "node:fs/promises";
import {join} from "node:path";
import {setImmediate as tick} from "node:timers/promises";
import pg from "pg";
import {contextRecord, createBatchExporter, createTracer} from "seikotrace";
import {createPostgresStore} from "seikotrace/postgres";

const {PGHOST:host, PGDATABASE:database, PGPORT, PGUSER:user} = process.env;
const port = Number(PGPORT);
assert.ok(host?.startsWith("/") && user && /^seikotrace_test_[a-f0-9]{16}$/.test(database));
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
const dir = await lstat(host);
assert.ok(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o777) === 0o700);
assert.ok((await lstat(join(host, ".s.PGSQL." + port))).isSocket());

const writers = 5, perWriter = 2000, batchSize = 100, runs = writers * perWriter;
const scope = {tenant:"load", app:"synthetic", environment:"test", name:"answer"};
const model = {provider:"demo", model:"mini"};
const from = 1800000000000, step = 300000, until = from + step;
const ids = new Set();
let active = 0, peak = 0;

async function produce(client, index) {
  let calls = 0, inserted = 0, duplicates = 0;
  const store = createPostgresStore({async query(sql, values) {
    peak = Math.max(peak, ++active);
    try {
      const result = await client.query(sql, values);
      const count = result.rows[0].inserted;
      inserted += count;
      if (!count) duplicates++;
      // Autocommit has completed. Hide the first acknowledgement from each writer.
      if (++calls === 1) throw Object.assign(new Error("Lost acknowledgement"), {code:"ECONNRESET"});
      return result;
    } finally { active--; }
  }}, scope);
  const exporter = createBatchExporter(store.appendMany, {batchSize, maxRecords:perWriter, retryMs:5});
  const tracer = createTracer(scope);
  for (let i = 0; i < perWriter; i++) {
    const {report} = await tracer.run(scope.name, async run => {
      await tracer.model("chat", model, span => span.setUsage({input:100 + index, cached:10, output:8}));
      run.setStatus("ok");
    });
    const record = contextRecord(report);
    record.run.startedAt = from + i; // Pin all writers to one rollup slot, even at a clock boundary.
    ids.add(record.run.traceId);
    assert.ok(exporter.submit(record));
    if ((i + 1) % batchSize === 0) await tick();
  }
  assert.ok(await exporter.close(60000));
  assert.deepEqual(exporter.stats(), {accepted:perWriter, delivered:perWriter, failed:0, archived:0,
    retries:1, invalid:0, overflow:0, rejectedClosed:0, pending:0, pendingBytes:0, inFlight:0, timeouts:0});
  assert.deepEqual({inserted, duplicates, calls}, {inserted:perWriter, duplicates:1, calls:perWriter / batchSize + 1});
}

const clients = Array.from({length:writers}, () => new pg.Client({
  host, port, user, database, ssl:false, connectionTimeoutMillis:5000, statement_timeout:15000,
}));
try {
  await Promise.all(clients.map(client => client.connect()));
  const start = performance.now();
  await Promise.all(clients.map(produce));
  const elapsedMs = performance.now() - start;
  assert.equal(peak, writers);
  assert.equal(ids.size, runs);
  const store = createPostgresStore(clients[0], scope);
  const rows = await store.read({from, until, limit:runs + 1});
  assert.equal(rows.length, runs);
  assert.ok(rows.every(row => ids.delete(row.run.traceId)) && ids.size === 0);
  const rates = [{...model, input:2, cached:1, output:4}];
  const {buckets} = await store.summary({from, until, step, rates});
  const input = runs * (100 + (writers - 1) / 2), cached = runs * 10, output = runs * 8;
  assert.deepEqual(buckets, [{from, until, runs, ok:runs, error:0, canceled:0, unknown:0,
    modelCalls:runs, metered:runs, input, cached, output, cacheReports:runs, dropped:0, priced:runs,
    costUsd:((input - cached) * 2 + cached + output * 4) / 1e6}]);
  console.log(JSON.stringify({workload:"synthetic TS tracer", writers, peak, runs, batchSize,
    retries:writers, lost:0, input, output, cached, elapsedMs:Math.round(elapsedMs),
    runsPerSecond:Math.round(runs * 1000 / elapsedMs)}));
} finally {
  await Promise.all(clients.map(client => client.end()));
}
