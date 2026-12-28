import assert from "node:assert/strict";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createPostgresStore} from "../dist/postgres.js";
import {startWorkbench} from "../dist/ui.js";
import {rates, record} from "./fixtures.mjs";

const scope = {app:"test", environment:"dev", name:"inspect"};
const detail = "?from=0&until=86400000";

async function workbench(t, options) {
  const {url,server} = await startWorkbench(options);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const {origin,hash} = new URL(url);
  return async (search, status=200, headers={}) => {
    const response = await fetch(origin + "/api/snapshot" + search, {
      headers:{Authorization:"Bearer " + hash.slice(1), ...headers}
    });
    assert.equal(response.status, status, search);
    assert.equal(response.headers.get("cache-control"), "no-store");
    if (status === 200 || status === 422) return response.json();
    assert.equal(await response.text(), "");
  };
}

function first({from, step}) {
  return {from, until:from + step - from % step,
    runs:20000, ok:19999, error:1, canceled:0, unknown:0, modelCalls:0,
    metered:0, input:0, output:0, cached:0, cacheReports:0, priced:0, costUsd:null, dropped:0};
}

test("summary windows bypass detail caps, reread rates and omit tenant, prices and records", async t => {
  const dir = await mkdtemp(join(tmpdir(), "summary-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = join(dir,"prices.json");
  await writeFile(path, JSON.stringify(rates));
  const sample = await record();
  const calls = [];
  const store = createPostgresStore({
    async query(sql, values) {
      calls.push({sql, values});
      const [,,, ,from,,step] = values;
      return {rows:sql.includes("summary(") ? [{bucket:first({from,step})}] : [{record:sample}]};
    }
  }, {tenant:"private-org", ...scope});
  const get = await workbench(t, {...store, demo:true, rates:path});
  for (const [name, hours, step] of [["",24,3600000],["1h",1,300000],["24h",24,3600000],
    ["7d",168,3600000],["30d",720,86400000]]) {
    const now = Date.now();
    const result = await get(name ? "?window=" + name : "");
    assert.equal(calls.length, 1);
    const {sql, values} = calls.pop();
    assert.match(sql, /seikotrace\.summary\(/);
    const {from,until} = result.source;
    assert.ok(until >= now && until <= Date.now());
    assert.equal(until - from, hours * 3600000);
    assert.deepEqual(values.slice(4,7), [from,until,step]);
    assert.deepEqual(JSON.parse(values[7]), rates);
    assert.deepEqual(result, {version:2, demo:true, source:{window:name || "24h", from, until},
      scope, buckets:[first({from, step})]});
  }
  assert.deepEqual(await get(detail), {version:1, demo:true, source:{window:"detail", from:0, until:86400000},
    rates, records:[sample]});
  assert.equal(calls.length, 1);
  assert.deepEqual(calls.pop().values.slice(4), [0,86400000,10001]);
  await writeFile(path, "private-data");
  assert.deepEqual(await get("",422), {error:"rates",window:"24h"});
  assert.equal(calls.length, 0);
});

test("detail requires authorization and canonical bounds before invoking either callback", async t => {
  await assert.rejects(startWorkbench({read:() => [], summary:true}), TypeError);
  const calls = [];
  const get = await workbench(t, {
    read(query) { calls.push(query); return []; },
    summary(query) { calls.push(query); return {scope,buckets:[]}; }
  });
  for (const path of ["",detail]) {
    await get(path, 401, {Authorization:"Bearer invalid"});
    await get(path, 403, {Origin:"null"});
  }
  for (const params of ["from=0&until=86400001", "from=1&until=1", "from=2&until=1", "until=1&from=0",
    "from=0&until=1&file=private", "from=0&until=1&until=2", "from=0&until=1.0", "from=%30&until=1",
    "from=00&until=1", "from=-1&until=0", "from=0&until=01", "from=9007199254740991&until=9007199254740992"])
    await get("?" + params, 404);
  assert.equal(calls.length, 0);
  const until = Number.MAX_SAFE_INTEGER, from = until - 1;
  await get(`?from=${from}&until=${until}`);
  assert.deepEqual(calls, [{from, until, limit:10001}]);
});

test("summary validation, query limits and backend failures never leak partial results", async t => {
  let result;
  const sample = await record();
  const get = await workbench(t, {summary:q => result(q), read:q => result(q)});
  for (const invalid of [
    () => {throw new Error("private path");},
    () => ({scope:{...scope,tenant:"private-org"},buckets:[]}),
    () => ({scope,buckets:[],secret:"private"}),
    q => ({scope,buckets:[{...first(q),record:sample}]}),
    q => { q.from = 0; return {scope,buckets:[first(q)]}; },
  ]) {
    result = invalid;
    assert.deepEqual(await get("?window=7d",422), {error:"source",window:"7d"});
  }
  result = () => [sample, {...sample, secret:"private"}];
  assert.deepEqual(await get(detail,422), {error:"source",window:"detail"});
  result = createPostgresStore({query:async () => ({rows:[{record:null}]})},
    {tenant:"private-org", ...scope}).read;
  assert.deepEqual(await get(detail,422), {error:"limit",window:"detail"});
  result = () => [sample];
  assert.deepEqual((await get("?from=0&until=300000")).records, [sample]);
});
