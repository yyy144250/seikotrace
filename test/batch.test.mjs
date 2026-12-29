import {AsyncLocalStorage} from "node:async_hooks";
import assert from "node:assert/strict";
import test from "node:test";
import {setImmediate as tick} from "node:timers/promises";
import {createBatchExporter, createTracer, RetryableExportError} from "../dist/index.js";
import {record} from "./fixtures.mjs";

const size = value => Buffer.byteLength(JSON.stringify(value));

test("direct batch hook handles concurrent bursts beyond the async callback limit", async () => {
  const batches = [];
  const exporter = createBatchExporter(async rows => { batches.push(rows); }, {batchSize:32});
  const tracer = createTracer({app:"test", onRunEnd:exporter.onRunEnd});
  const runs = await Promise.all(Array.from({length:96}, () => tracer.run("inspect", () => "private")));
  const failure = new Error("private");
  await assert.rejects(tracer.run("inspect", () => { throw failure; }), e => e === failure);
  assert.equal(runs[0].value, "private");
  runs[0].report.run.name = "private";
  assert.deepEqual(await tracer.flush(), {lost:0});
  assert.equal(exporter.stats().pending, 97);
  assert.equal(batches.length, 0);
  assert.equal(await exporter.close(), true);
  assert.deepEqual(batches.map(b => b.length), [32,32,32,1]);
  assert.equal(batches.at(-1)[0].run.status, "error");
  assert.equal(new Set(batches.flat().map(r => r.run.traceId)).size, 97);
  assert.doesNotMatch(JSON.stringify(batches), /private|insights|metrics/);
});

test("count and oldest-record deadline both trigger writes without flush", {timeout:2000}, async () => {
  const sample = await record();
  const batches = [];
  const done = Promise.withResolvers();
  const exporter = createBatchExporter(async rows => {
    batches.push(rows.length);
    if (batches.length === 2) done.resolve();
  }, {batchSize:2, intervalMs:25});
  exporter.submit(sample);
  exporter.submit(sample);
  await tick();
  assert.deepEqual(batches, [2]);
  exporter.submit(sample);
  const keepAlive = setTimeout(() => done.reject(new Error("timer did not fire")), 1000);
  try { await done.promise; } finally { clearTimeout(keepAlive); }
  assert.deepEqual(batches, [2,1]);
  assert.equal(await exporter.close(), true);
});

test("UTF-8 limits include the active prefix and exact array framing", async () => {
  const row = await record({name:"检查数据"});
  const bytes = size(row);
  const gate = Promise.withResolvers();
  const calls = [];
  const exporter = createBatchExporter(async rows => {
    calls.push(rows.length);
    await gate.promise;
  }, {batchBytes:size([row,row]), maxBytes:3*bytes, maxRecords:8});
  assert.equal(exporter.submit(row), true);
  assert.equal(exporter.submit(row), true);
  await tick();
  assert.deepEqual(calls, [2]);
  assert.equal(exporter.submit(row), true);
  assert.equal(exporter.submit(row), false);
  assert.equal(exporter.submit({...row, secret:"private"}), false);
  assert.deepEqual(exporter.stats(), {accepted:3, delivered:0, archived:0, failed:0, overflow:1, invalid:1,
    rejectedClosed:0, retries:0, timeouts:0, pending:3, pendingBytes:3*bytes, inFlight:2});
  gate.resolve();
  assert.equal(await exporter.flush(), true);
  assert.deepEqual(calls, [2,1]);
  assert.equal(exporter.stats().pendingBytes, 0);
  assert.equal(createBatchExporter(async () => {}, {batchBytes:bytes+1}).submit(row), false);
  assert.equal(createBatchExporter(async () => {}, {maxBytes:bytes-1}).submit(row), false);
});

test("only explicit transient errors replay immutable batches, including an inserted count of zero", async () => {
  const row = await record();
  const original = structuredClone(row);
  const calls = [];
  const exporter = createBatchExporter(async rows => {
    calls.push(structuredClone(rows));
    rows[0].run.name = "mutated";
    if (calls.length < 3) throw new RetryableExportError("private");
    return 0;
  }, {retryMs:1});
  exporter.submit(row);
  row.run.name = "changed";
  assert.equal(await exporter.flush(), true);
  assert.deepEqual(calls, [[original], [original], [original]]);
  assert.equal(exporter.stats().delivered, 1);
  assert.equal(exporter.stats().retries, 2);
  assert.doesNotMatch(JSON.stringify(exporter.stats()), /private/);
});

test("exhaustion, permanent failures and invalid acknowledgments settle and release capacity", async () => {
  const row = await record();
  let attempts = 0;
  const exporter = createBatchExporter(async () => {
    attempts++;
    if (attempts <= 2) throw new RetryableExportError();
    if (attempts === 3) throw Object.assign(new Error("private"), {retryable:true});
    if (attempts === 4) return 2;
    return 1;
  }, {maxRetries:1, retryMs:1, batchSize:1});
  for (let i=0; i<4; i++) exporter.submit(row);
  assert.equal(await exporter.close(), true);
  assert.equal(attempts, 5);
  assert.equal(exporter.stats().failed, 3);
  assert.equal(exporter.stats().delivered, 1);
  assert.equal(exporter.stats().retries, 1);
});

test("timeouts detach individual waiters without freeing capacity or replaying a pending write", async () => {
  const row = await record();
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let calls = 0;
  const exporter = createBatchExporter(async () => gates[calls++].promise, {maxRecords:2, batchSize:1});
  exporter.submit(row);
  const first = exporter.flush();
  exporter.submit(row);
  await tick();
  assert.equal(exporter.submit(row), false);
  assert.equal(await exporter.flush(0), false);
  assert.equal(await exporter.close(5), false);
  const remaining = exporter.close();
  assert.equal(exporter.submit(row), false);
  assert.equal(calls, 1);
  gates[0].resolve();
  assert.equal(await first, true);
  assert.equal(exporter.stats().pending, 1);
  gates[1].resolve();
  assert.equal(await remaining, true);
  assert.equal(await exporter.close(0), true);
  assert.equal(calls, 2);
  assert.deepEqual(exporter.stats(), {accepted:2, delivered:2, archived:0, failed:0, overflow:1, invalid:0,
    rejectedClosed:1, retries:0, timeouts:2, pending:0, pendingBytes:0, inFlight:0});
});

test("invalid options fail before accepting work or closing", async () => {
  const write = async () => {};
  for (const options of [{maxRecords:0}, {maxBytes:Infinity}, {batchSize:257}, {batchBytes:2},
    {intervalMs:0}, {maxRetries:11}, {retryMs:1.5}])
    assert.throws(() => createBatchExporter(write, options), TypeError);
  const exporter = createBatchExporter(write);
  assert.throws(() => exporter.flush(2**31), TypeError);
  assert.throws(() => exporter.close(-1), TypeError);
  assert.equal(exporter.submit(await record()), true);
  await exporter.close();
});

test("a lazy singleton exporter does not retain the first request context", async () => {
  const requests = new AsyncLocalStorage(), observed = [];
  const exporter = requests.run("first", () => createBatchExporter(async () => {
    observed.push(requests.getStore());
  }, {batchSize:1}));
  const data = await record();
  for (const id of ["second","third"]) requests.run(id, () => exporter.submit(data));
  assert.ok(await exporter.close());
  assert.deepEqual(observed,[undefined,undefined]);
});
