import assert from "node:assert/strict";
import test from "node:test";
import {appendFile, mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createBatchExporter, createJournal, RetryableExportError} from "../dist/index.js";
import {createPostgresStore} from "../dist/postgres.js";
import {record} from "./fixtures.mjs";

const scope = {app:"test", environment:"dev", name:"inspect", tenant:"private-org"};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "batch-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return join(dir, "private-path.jsonl");
}

test("archive only after transient exhaustion, then replay safely even after a lost acknowledgement", async t => {
  const path = await fixture(t);
  const fallback = createJournal(path);
  const rows = [await record({text:"private-text"}), await record()];
  let calls = 0;
  const stored = new Set();
  const store = createPostgresStore({async query(sql, [, json]) {
    const before = stored.size;
    for (const row of JSON.parse(json)) stored.add(row.run.traceId);
    if (++calls <= 2) throw Object.assign(new Error("private"), {code:"ECONNRESET"});
    return {rows:[{inserted:stored.size - before}]};
  }}, scope);
  const exporter = createBatchExporter(store.appendMany, {fallback, maxRetries:1, retryMs:1});
  for (const row of rows) exporter.submit(row);
  assert.equal(await exporter.close(), true);
  assert.equal(calls, 2);
  const {retries, delivered, archived, failed, pending} = exporter.stats();
  assert.deepEqual({retries, delivered, archived, failed, pending},
    {retries:1, delivered:0, archived:2, failed:0, pending:0});
  const raw = await readFile(path, "utf8");
  assert.doesNotMatch(raw, /private|metrics|insights/);
  assert.deepEqual(await Array.fromAsync(fallback.read()), rows);
  assert.deepEqual(await store.replay(createJournal(path)), {records:2, inserted:0});
  assert.equal(await readFile(path, "utf8"), raw);
});

test("archive uses the original snapshot and counts individual journal failures separately", async t => {
  const path = await fixture(t);
  const row = await record();
  const fallback = createJournal(path, {maxBytes:Buffer.byteLength(JSON.stringify(row)) + 1});
  const exporter = createBatchExporter(async batch => {
    batch[0].run.name = "mutated";
    throw new RetryableExportError("private");
  }, {fallback, maxRetries:0});
  exporter.submit(row);
  exporter.submit(row);
  assert.equal(await exporter.close(), true);
  assert.deepEqual(await Array.fromAsync(fallback.read()), [row]);
  assert.equal(exporter.stats().archived, 1);
  assert.equal(exporter.stats().failed, 1);
  assert.equal(exporter.stats().pending, 0);
  assert.doesNotMatch(JSON.stringify(exporter.stats()), /private|mutated/);
  await assert.rejects(fallback.appendRecord({...row, version:0}), /Invalid journal/);
});

test("overflow, rejected inputs and permanent failures never reach the fallback", async t => {
  const fallback = createJournal(await fixture(t));
  const row = await record();
  const exporter = createBatchExporter(async () => { throw new Error("private"); }, {fallback, maxRecords:1});
  assert.equal(exporter.submit({...row, version:0}), false);
  assert.equal(exporter.submit(row), true);
  assert.equal(exporter.submit(row), false);
  assert.equal(await exporter.close(), true);
  assert.equal(exporter.submit(row), false);
  assert.equal(exporter.stats().failed, 1);
  assert.equal(exporter.stats().archived, 0);
  assert.deepEqual(await Array.fromAsync(fallback.read()), []);
});

test("replay validates scope and preserves committed prefixes and the file on later corruption", async t => {
  const path = await fixture(t);
  const journal = createJournal(path);
  const calls = [];
  const store = createPostgresStore({async query(sql, [, json]) {
    calls.push(JSON.parse(json).length);
    return {rows:[{inserted:1}]};
  }}, scope);
  assert.deepEqual(await store.replay(journal), {records:0, inserted:0});
  await journal.appendRecord(await record({app:"wrong"}));
  await assert.rejects(store.replay(journal), /scope/);
  assert.equal(calls.length, 0);
  const line = JSON.stringify(await record({calls:0})) + "\n";
  await writeFile(path, line.repeat(256) + "private-data\n");
  await assert.rejects(store.replay(journal), {message:"Invalid journal record at line 257"});
  assert.deepEqual(calls, [256]);
  assert.equal(await readFile(path, "utf8"), line.repeat(256) + "private-data\n");
  await writeFile(path, line.repeat(256));
  await appendFile(path, JSON.stringify(await record()) + "\n");
  assert.deepEqual(await store.replay(journal), {records:257, inserted:2});
  assert.deepEqual(calls, [256,256,1]);
});
