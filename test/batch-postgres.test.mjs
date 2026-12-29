import assert from "node:assert/strict";
import test from "node:test";
import {createBatchExporter, createTracer, RetryableExportError} from "../dist/index.js";
import {createPostgresStore} from "../dist/postgres.js";
import {record} from "./fixtures.mjs";

const scope = {app:"test", environment:"dev", name:"inspect", tenant:"private-org"};

test("a lost commit acknowledgement resends the same measured records and accepts duplicate confirmation", async () => {
  const calls = [];
  const store = createPostgresStore({async query(sql, values) {
    calls.push({sql, values});
    if (calls.length === 1) throw Object.assign(new Error("private connection"), {code:"ECONNRESET"});
    return {rows:[{inserted:0}]};
  }}, scope);
  const exporter = createBatchExporter(store.appendMany, {retryMs:1});
  const tracer = createTracer({...scope, onRunEnd:exporter.onRunEnd});
  await Promise.all([tracer.run(scope.name, () => "secret"), tracer.run(scope.name, () => 42)]);
  assert.equal(await exporter.close(), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
  const batch = JSON.parse(calls[0].values[1]);
  assert.equal(new Set(batch.map(r => r.run.traceId)).size, 2);
  assert.doesNotMatch(JSON.stringify(batch), /secret|private/);
  assert.equal(exporter.stats().retries, 1);
  assert.equal(exporter.stats().delivered, 2);
});

test("only explicit transient driver codes on ingest survive redaction as retryable", async () => {
  let fault, accessed = false;
  const store = createPostgresStore({async query() { throw fault; }}, scope);
  const sample = await record();
  for (const code of ["40001", "40P01", "08006", "57P03", "53300", "55P03", "ETIMEDOUT"]) {
    fault = Object.assign(new Error("private connection"), {code, detail:"private parameter"});
    await assert.rejects(store.append(sample), e => e instanceof RetryableExportError &&
      e.message === "PostgreSQL query failed" && !e.cause && !e.code && !e.detail);
    await assert.rejects(store.read({from:0, until:100, limit:1}), e => !(e instanceof RetryableExportError) &&
      e.message === "PostgreSQL query failed");
  }
  for (fault of [null, "private", {}, {get code() { accessed = true; return "40001"; }},
    ...["P0001", "23505", "28P01", "57014", "08004", "OTHER"].map(code => ({code}))]) {
    await assert.rejects(store.append(sample), e => !(e instanceof RetryableExportError) &&
      e.message === "PostgreSQL query failed");
  }
  assert.equal(accessed, false);
});

test("scope violations, conflicts and malformed acknowledgements do not retry or split a batch", async () => {
  let writes = 0;
  const store = createPostgresStore({async query() {
    writes++;
    if (writes === 1) throw Object.assign(new Error("private conflict"), {code:"P0001"});
    return {rows:[{inserted:3}]};
  }}, scope);
  const exporter = createBatchExporter(store.appendMany, {retryMs:1, batchSize:2});
  const row = await record();
  exporter.submit(await record({app:"wrong"}));
  for (let i=0; i<5; i++) exporter.submit(row);
  assert.equal(await exporter.close(), true);
  assert.equal(writes, 2);
  assert.equal(exporter.stats().failed, 6);
  assert.equal(exporter.stats().retries, 0);
});

test("preserve explicit retry signals and distinguish a missing socket from an unrelated file", async () => {
  const row = await record();
  for (const fault of [new RetryableExportError("private"), {code:"ENOENT",syscall:"connect"},
                       {code:"ENOENT",syscall:"open"}]) {
    const store = createPostgresStore({async query() { throw fault; }}, scope);
    await assert.rejects(store.append(row), e =>
      (e instanceof RetryableExportError) === (fault.syscall !== "open") && e.message === "PostgreSQL query failed");
  }
});
