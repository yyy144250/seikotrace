import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, chmod, link, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTracer, createJournal, contextRecord } from "../dist/index.js";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "journal-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  return join(dir, "private-path.jsonl");
}

async function sample(name = "样本") {
  const tracer = createTracer({app:"demo"});
  return (await tracer.run(name, () => tracer.tool("read", h => {
    h.output({ref:"private-ref", text:"private-text"});
  }))).report;
}

test("opt-in journal exports only context records and survives reopening", async t => {
  const path = await fixture(t);
  const journal = createJournal(path);
  assert.deepEqual(await Array.fromAsync(journal.read()), []);
  await assert.rejects(stat(path), {code:"ENOENT"});
  const tracer = createTracer({app:"demo", onRunEnd:journal.append});
  const {report} = await tracer.run("sample", () => "business-result");
  assert.deepEqual(await tracer.flush(), {lost:0});
  const other = await sample();
  const expected = [contextRecord(report), contextRecord(other)];
  const task = journal.append({...other, toJSON:() => "private-data"});
  other.run.name = "mutated";
  await task;
  const raw = await readFile(path, "utf8");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.doesNotMatch(raw, /private-|business-result|metrics|insights|mutated/);
  assert.equal(raw, expected.map(r => JSON.stringify(r) + "\n").join(""));
  assert.deepEqual(await Array.fromAsync(createJournal(path).read()), expected);
});

test("serializes overlapping writes, bounds backlog and reads a stable length", async t => {
  const journal = createJournal(await fixture(t));
  const report = await sample();
  const names = Array.from({length:64}, (_,i) => "sample" + i);
  const writes = names.map(name => journal.append({...report,run:{...report.run,name}}));
  await assert.rejects(journal.append(report), /queue is full/);
  await Promise.all(writes);
  const before = journal.append(report);
  const reader = journal.read();
  const first = reader.next();
  const after = journal.append(report);
  await Promise.all([before, after]);
  const records = [(await first).value, ...await Array.fromAsync(reader)];
  assert.deepEqual(records.map(r => r.run.name), [...names, report.run.name]);
  assert.equal((await Array.fromAsync(journal.read())).length, 66);
});

test("exact UTF-8 file limit rejects overflow without deleting data and flush counts losses", async t => {
  const path = await fixture(t);
  const report = await sample();
  const maxBytes = Buffer.byteLength(JSON.stringify(contextRecord(report)) + "\n");
  for (const n of [0, -1, 0.1, NaN, Infinity]) assert.throws(() => createJournal(path, {maxBytes:n}));
  const journal = createJournal(path, {maxBytes});
  await journal.append(report);
  const before = await readFile(path);
  assert.equal(before.length, maxBytes);
  await assert.rejects(journal.append(report), /full/);
  const tracer = createTracer({app:"demo", onRunEnd:journal.append});
  assert.equal((await tracer.run("demo", () => "ok")).value, "ok");
  assert.deepEqual(await tracer.flush(), {lost:1});
  assert.deepEqual(await readFile(path), before);
  await assert.rejects(createJournal(path,{maxBytes:maxBytes-1}).read().next(), /maxBytes/);
});

test("streams across chunks, rejects partial tails and keeps the queue usable after repair", async t => {
  const path = await fixture(t);
  const journal = createJournal(path);
  const report = await sample();
  const line = JSON.stringify(contextRecord(report));
  const raw = " ".repeat(65535) + line + "\n" + line;
  await writeFile(path, raw, {mode:0o600});
  const reader = journal.read();
  assert.deepEqual((await reader.next()).value, contextRecord(report));
  await assert.rejects(reader.next(), /Incomplete/);
  await assert.rejects(journal.append(report), /Incomplete/);
  assert.equal(await readFile(path, "utf8"), raw);
  await appendFile(path, "\n");
  await journal.append(report);
  assert.equal((await Array.fromAsync(journal.read())).length, 3);
});

test("strictly validates each line without exposing paths, payloads or parser errors", async t => {
  const path = await fixture(t);
  const journal = createJournal(path);
  const record = contextRecord(await sample());
  let reads = 0;
  const changing = {...record,run:{...record.run,get name(){return ++reads === 1 ? "ok" : "sk-private";}}};
  await assert.rejects(journal.append(changing),{message:"Invalid journal report"});
  assert.equal(reads,0);
  for (const bad of ["", "private-data", JSON.stringify({...record,secret:"private-data"}), Buffer.from([0xff])]) {
    await writeFile(path, JSON.stringify(record) + "\n", {mode:0o600});
    await appendFile(path, bad);
    await appendFile(path, "\n");
    await assert.rejects(Array.fromAsync(journal.read()), {message:"Invalid journal record at line 2"});
  }
  await writeFile(path, " ".repeat(4 * 1024 * 1024) + "\n");
  await assert.rejects(journal.read().next(), /too large/);
  await assert.rejects(journal.append({get run(){throw new Error("private-data");}}),
    {message:"Invalid journal report"});
});

test("rejects duplicate JSON keys before accepting a journal record", async t => {
  const path = await fixture(t);
  const row = contextRecord(await sample("stage:read"));
  const text = JSON.stringify(row);
  const escaped = text.replace('"name":', '"na\\u006de":');
  await writeFile(path, escaped + "\n", {mode:0o600});
  assert.deepEqual(await Array.fromAsync(createJournal(path).read()), [row]);
  for (const bad of [text.replace('"version":1', '"version":2,"version":1'),
                     text.replace('"name":', '"na\\u006de":"private","name":')]) {
    await writeFile(path, bad + "\n");
    await assert.rejects(createJournal(path).read().next(), {message:"Invalid journal record at line 1"});
  }
});

test("rejects unsafe files on read and append without changing their contents", async t => {
  const path = await fixture(t);
  const report = await sample();
  const original = "private-data\n";
  await writeFile(path, original, {mode:0o600});
  async function rejects(target) {
    const journal = createJournal(target);
    for (const task of [() => journal.read().next(), () => journal.append(report)]) {
      await assert.rejects(task(), error => {
        assert.doesNotMatch(error.message, /private-/);
        return true;
      });
    }
    assert.equal(await readFile(path, "utf8"), original);
  }
  await chmod(path, 0o644);
  await rejects(path);
  await chmod(path, 0o600);
  await symlink(path, path + ".symlink");
  await rejects(path + ".symlink");
  await link(path, path + ".link");
  await rejects(path + ".link");
  await rejects(join(path, ".."));
});
