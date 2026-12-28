import assert from "node:assert/strict";
import test from "node:test";
import {createTracer} from "../dist/index.js";
import {createPostgresStore} from "../dist/postgres.js";
import {parseSummary, PostgresReadLimitError} from "../dist/summary.js";
import {record, rates} from "./fixtures.mjs";

const scope = {app:"test", environment:"dev", name:"inspect"};
const config = {tenant:"private-org", ...scope};
const window = {from:1, until:24, step:10};
const query = {from:1, until:24, step:300000};
const details = {from:1, until:24, limit:10001};
const bucket = {from:1, until:10, runs:2, ok:1, error:1, canceled:0, unknown:0,
  modelCalls:3, metered:2, input:20, output:2, cached:1, cacheReports:2, priced:1, costUsd:0.001, dropped:3};

function setup() {
  const calls = [];
  const pool = {
    rows:[],
    async query(sql, values) {
      calls.push({sql, values});
      return {rows:this.rows};
    }
  };
  return {pool, calls, ...createPostgresStore(pool, {...config})};
}

test("PostgreSQL binds one validated batch and exposes the database's inserted count", async () => {
  const {append, appendMany, calls, pool} = setup();
  const a = await record({text:"private-content"}), b = await record();
  assert.equal(await appendMany([]), 0);
  for (const rows of [[a, {...b, extra:true}], [a, await record({name:"other"})], Array(257).fill(a)])
    await assert.rejects(appendMany(rows));
  assert.equal(calls.length, 0);
  pool.rows = [{inserted:2}];
  assert.equal(await appendMany([a,b,a]), 2);
  const [{sql,values}] = calls;
  assert.match(sql, /seikotrace\.ingest\(\$1::text,\$2::jsonb\)/);
  assert.doesNotMatch(sql, /private-org|inspect/);
  assert.equal(values[0], config.tenant);
  assert.doesNotMatch(values[1], /private-content/);
  assert.deepEqual(JSON.parse(values[1]), [a,b,a]);
  pool.rows = [{inserted:0}];
  assert.equal(await append(a), 0);
  for (pool.rows of [[], [{inserted:2}], [{inserted:-1}], [{inserted:"1"}]])
    await assert.rejects(append(a), /write result/);
});

test("PostgreSQL rejects oversized UTF-8 batches and snapshots", async () => {
  const sample = await record({calls:0});
  const label = "测".repeat(96);
  for (let i = 1; i <= 255; i++) sample.run.spans.push({
    id:i.toString(16).padStart(16,"0"), name:label, kind:"model", model:label, provider:"demo",
    status:"ok", startMs:0, durationMs:0,
  });
  const {calls, appendMany, read, pool} = setup();
  const many = Array(200).fill(sample);
  await assert.rejects(appendMany(many), /batch too large/);
  assert.equal(calls.length, 0);
  pool.rows = many.map(record => ({record}));
  await assert.rejects(read(details), PostgresReadLimitError);
});

test("PostgreSQL hook exports only measured v1 data and failed exports increment lost", async () => {
  const {onRunEnd, calls, pool, read, append, summary} = setup();
  const tracer = createTracer({...scope, onRunEnd});
  pool.rows = [{inserted:1}];
  const {report} = await tracer.run(scope.name, () => "private");
  assert.deepEqual(await tracer.flush(), {lost:0});
  assert.deepEqual(JSON.parse(calls[0].values[1]), [{version:1, run:report.run, flow:report.flow}]);
  pool.query = async () => { throw new Error("private database credentials"); };
  await tracer.run(scope.name, () => {});
  assert.deepEqual(await tracer.flush(), {lost:1});
  for (const promise of [read(details), append(await record()), summary(query)])
    await assert.rejects(promise, {message:"PostgreSQL query failed"});
});

test("PostgreSQL read binds a fixed scope and rejects invalid or over-budget results", async () => {
  for (const invalid of [{app:"*"}, {tenant:""}, {environment:"?"}, {name:"../all"}])
    assert.throws(() => createPostgresStore({query() {}}, {...config, ...invalid}));
  const {pool, read, calls} = setup();
  for (const invalid of [{limit:10002}, {limit:0}, {from:-1}, {until:1}, {from:1.5}, {until:2**53}])
    await assert.rejects(read({...details, ...invalid}));
  assert.equal(calls.length, 0);
  const sample = await record({at:1});
  pool.rows = [{record:sample}];
  assert.deepEqual(await read({...details, tenant:"other"}), [sample]);
  assert.deepEqual(calls[0].values, ["private-org","test","dev","inspect",1,24,10001]);
  assert.match(calls[0].sql, /started_ms >= \$5 AND started_ms < \$6\s+ORDER BY started_ms, trace_id LIMIT \$7/);
  for (const r of [await record({at:0}), await record({at:24}), await record({app:"other"}),
    await record({environment:"other"}), {...sample,version:99}]) {
    pool.rows = [{record:sample}, {record:r}];
    await assert.rejects(read(details));
  }
  pool.rows = [{record:sample}, {record:null}];
  await assert.rejects(read(details), PostgresReadLimitError);
  await assert.rejects(read({...details,limit:1}), PostgresReadLimitError);
});

test("PostgreSQL summary uses only the rollup query and supplies validated price fields", async () => {
  const {pool, summary, calls} = setup();
  for (const invalid of [{step:0}, {step:1}, {until:300000001}, {rates:[{...rates[0],extra:"private"}]}, {from:24}, {rates:[...rates,...rates]}])
    await assert.rejects(summary({...query, ...invalid}));
  assert.equal(calls.length, 0);
  const clipped = {...bucket,until:24};
  pool.rows = [{bucket:clipped}];
  assert.deepEqual(await summary({...query, rates}), {scope,buckets:[clipped]});
  assert.equal(calls.length, 1);
  const [{sql,values}] = calls;
  assert.match(sql, /seikotrace\.summary\(/);
  assert.doesNotMatch(sql, /record|private-org/);
  assert.deepEqual(values.slice(0,-1), ["private-org","test","dev","inspect",1,24,300000]);
  assert.deepEqual(JSON.parse(values.at(-1)), rates);
  pool.rows = [{bucket:{...clipped, tenant:"private"}}];
  await assert.rejects(summary(query));
});

test("summary allows sparse clipped buckets, rejects unsafe counters, overlaps and unexpected fields", () => {
  const last = {...bucket, from:20, until:24, priced:0, costUsd:null};
  const parse = buckets => parseSummary({scope,buckets},window);
  assert.deepEqual(parse([]), {scope,buckets:[]});
  assert.deepEqual(parse([bucket,last]), {scope,buckets:[bucket,last]});
  assert.deepEqual(parse([{...bucket,costUsd:0}]).buckets[0].costUsd, 0);
  for (const patch of [{from:0}, {from:2}, {until:9}, {until:11}, {runs:3}, {runs:0,ok:0,error:0},
    {input:2**53}, {dropped:-1}, {cached:21}, {cacheReports:3}, {metered:4}, {priced:3},
    {costUsd:null}, {costUsd:Infinity}, {costUsd:-1}, {priced:0}, {ok:1.5}, {tenant:"secret"}])
    assert.throws(() => parse([{...bucket,...patch}]));
  for (const buckets of [[bucket,bucket], [last,bucket], [{...last,until:25}], Array(2)])
    assert.throws(() => parse(buckets));
  assert.throws(() => parseSummary({scope:config,buckets:[]},window));
  let accessed = false;
  assert.throws(() => parse([{...bucket, get runs(){ accessed = true; return 2; }}]));
  assert.equal(accessed, false);
});
