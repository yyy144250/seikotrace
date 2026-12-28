import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFile, chmod, mkdtemp, readdir, rm, truncate, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJournal } from "../dist/index.js";
import { startWorkbench } from "../dist/ui.js";
import { rates, record } from "./fixtures.mjs";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const api = "/api/snapshot";

async function launch(t, ...args) {
  const cwd = await mkdtemp(join(tmpdir(), "ui-"));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  const child = spawn(process.execPath, [cli, "ui", ...args], {cwd, timeout:30000});
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", data => stderr += data);
  t.after(async () => {
    child.kill(args.length ? "SIGTERM" : "SIGINT");
    assert.deepEqual(await closed, [0, null], stderr);
    assert.equal(stderr, "");
  });
  const output = createInterface({input:child.stdout});
  const {value} = await output[Symbol.asyncIterator]().next();
  assert.ok(value, stderr);
  return {cwd, ...client(value)};
}

async function source(t, read, options = {}) {
  const {url, server} = await startWorkbench({read, ...options});
  t.after(() => new Promise(resolve => server.close(resolve)));
  return client(url);
}

function client(value) {
  assert.match(value, /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#[a-f0-9]{64}$/);
  const url = new URL(value);
  const token = url.hash.slice(1);
  const auth = {Authorization:"Bearer " + token};

  // http.request preserves the exact request target and lets us override Host.
  function get(path, status, headers = {}, method = "GET") {
    return new Promise((resolve, reject) => {
      const req = request({host:url.hostname, port:url.port, path, headers, method, agent:false}, res => {
        let body = "";
        res.setEncoding("utf8").on("data", data => body += data);
        res.on("error", reject);
        res.on("end", () => resolve({code:res.statusCode, headers:res.headers, body}));
      });
      req.on("error", reject);
      req.end();
    }).then(response => {
      assert.equal(response.code, status, path);
      assert.equal(response.headers["cache-control"], "no-store");
      assert.equal(response.headers["access-control-allow-origin"], undefined);
      assert.ok(!response.body.includes(token));
      return response;
    });
  }
  async function snapshot(error) {
    const response = await get(api, error ? 422 : 200, auth);
    assert.match(response.headers["content-type"], /^application\/json/);
    const result = JSON.parse(response.body);
    if (error) assert.deepEqual(result, {error});
    return result;
  }
  return {get, auth, url, snapshot};
}

test("ui serves only local assets and requires an exact host, origin and bearer", async t => {
  const {get, auth, url} = await launch(t);
  const root = await get("/", 200);
  assert.equal(root.body, (await get("/index.html", 200)).body);
  assert.match(root.headers["content-type"], /^text\/html/);
  assert.match(root.headers["content-security-policy"], /script-src 'self';/);
  assert.match(root.headers["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(root.headers["referrer-policy"], "no-referrer");
  assert.equal(root.headers["x-content-type-options"], "nosniff");
  for (const file of ["/app.js","/engine.js","/styles.css"]) {
    const asset = await get(file, 200);
    assert.match(asset.headers["content-type"], file.endsWith("js") ? /javascript/ : /css/);
    assert.ok(asset.body.length);
  }
  for (const path of ["/../cli.js", "/%2e%2e/cli.js", "/foo/bar.js", "/missing.js", "/seikotrace.jsonl",
    "/app.js?path=private", api + "?file=private", api + "?window=24h", api + "?token=" + url.hash.slice(1)]) {
    await get(path, 404, auth);
  }
  await get(api, 401);
  await get(api, 401, {Authorization:"Bearer " + "0".repeat(64)});
  await get(api, 401, {Authorization:[auth.Authorization, auth.Authorization]});
  await get(api, 403, {...auth, Host:"localhost:" + url.port});
  await get("/", 403, {Host:"127.0.0.1"});
  await get(api, 403, {...auth, Origin:"null"});
  await get(api, 403, {...auth, Origin:[url.origin, url.origin]});
  await get(api, 403, {...auth, Origin:"https://example.invalid"});
  await get(api, 200, {...auth, Origin:url.origin});
  for (const method of ["POST","OPTIONS","HEAD"]) await get(api, 405, auth, method);
});

test("ui never creates the default journal and rereads validated records on demand", async t => {
  const {cwd, snapshot} = await launch(t);
  assert.deepEqual(await snapshot(), {version:1, records:[], rates:[], demo:false});
  assert.deepEqual(await readdir(cwd), []);
  const path = join(cwd, "seikotrace.jsonl");
  const sample = await record({text:"private-text"});
  await createJournal(path).append(sample);
  for (const result of await Promise.all([snapshot(),snapshot()]))
    assert.deepEqual(result, {version:1, records:[sample], rates:[], demo:false});
  await chmod(path, 0o644);
  await snapshot("journal");
  await chmod(path, 0o600);
  await appendFile(path, "private-data\n");
  await snapshot("journal");
  await truncate(path, 32 * 1024 * 1024 + 1);
  await snapshot("limit");
});

test("ui validates all journals and current prices before sending any rows", async t => {
  const {cwd, snapshot} = await launch(t, "one", "two", "--demo", "--port", "0", "--rates", "prices");
  const prices = join(cwd, "prices");
  const path = join(cwd, "two");
  const first = await record(), second = await record({app:"other"});
  const requestId = "11111111-2222-3333-4444-555555555555";
  first.run.spans.find(s => s.kind === "model").requestId = requestId;
  await createJournal(join(cwd, "one")).append(first);
  await writeFile(prices, JSON.stringify(rates));
  await snapshot("journal");
  await createJournal(path).append(second);
  assert.deepEqual(await snapshot(), {version:1, records:[first,second], rates, demo:true});
  for (const data of ["private-data", [{...rates[0], secret:"private"}], [...rates,...rates],
    [{...rates[0], input:0.0000001}]]) {
    await writeFile(prices, JSON.stringify(data));
    await snapshot("rates");
  }
  const raw = JSON.stringify(rates);
  for (const data of ["\uFEFF" + raw, raw.replace('"input":2', '"input":2,"in\\u0070ut":0')]) {
    await writeFile(prices, data);
    await snapshot("rates");
  }
  await truncate(prices, 1024 * 1024 + 1);
  await snapshot("limit");
  await writeFile(prices, "[]");
  await truncate(path);
  assert.deepEqual(await snapshot(), {version:1, records:[first], rates:[], demo:true});
  await createJournal(path).append(first);
  await snapshot("duplicate");
  await truncate(path);
  second.run.spans.find(s => s.kind === "model").requestId = requestId;
  await createJournal(path).append(second);
  await snapshot("duplicate");
});

test("ui caps journal and record counts across files", async t => {
  const many = await launch(t, ...Array(17).fill("log"));
  await many.snapshot("limit");
  const {cwd, snapshot} = await launch(t, "one", "two");
  const row = await record({calls:0});
  const lines = Array.from({length:10001}, (_, i) => {
    row.run.traceId = (i + 1).toString(16).padStart(32, "0");
    return JSON.stringify(row) + "\n";
  });
  await writeFile(join(cwd, "one"), lines.slice(0,5000).join(""), {mode:0o600});
  await writeFile(join(cwd, "two"), lines.slice(5000).join(""), {mode:0o600});
  await snapshot("limit");
});

test("ui rejects invalid arguments without printing their contents", () => {
  for (const flags of [["--port","65536"], ["--port","1.5"], ["--port","-1"], ["--rates"],
    ["--demo","--demo"], ["--host","private"], ["--rates","private","--rates","other"]]) {
    const result = spawnSync(process.execPath, [cli, "ui", ...flags], {encoding:"utf8", timeout:5000});
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private/);
  }
});

test("workbench only queries authorized, fixed windows and returns server-side bounds", async t => {
  const queries = [];
  const {get,auth} = await source(t, async query => {
    queries.push(query);
    return [];
  });
  const path = api + "?window=1h";
  await get("/", 200);
  await get(api, 401);
  await get(path, 401, {Authorization:"Bearer bad"});
  await get(path, 403, {...auth, Host:"localhost"});
  await get(path, 403, {...auth, Origin:"null"});
  await get(path, 405, auth, "POST");
  for (const query of ["?window=all", "?window=1h&window=7d", "?window=1h&query=private",
    "?window=1%68", "?from=0&until=1", "?limit=1", "?sql=private", "?file=private"])
    await get(api + query, 404, auth);
  assert.equal(queries.length, 0);
  for (const [name,hours] of [["",24],["1h",1],["24h",24],["7d",168],["30d",720]]) {
    const start = Date.now();
    const result = await get(name ? api + "?window=" + name : api, 200, auth);
    assert.equal(queries.length, 1);
    const q = queries.pop();
    assert.ok(q.until >= start && q.until <= Date.now());
    assert.deepEqual(q, {from:q.until - hours*3600000, until:q.until, limit:10001});
    assert.deepEqual(JSON.parse(result.body), {version:1, demo:false, records:[], rates:[],
      source:{window:name || "24h", from:q.from, until:q.until}});
  }
});

test("workbench streams independent refreshes serially and rereads the local rates", async t => {
  const dir = await mkdtemp(join(tmpdir(), "workbench-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const prices = join(dir, "prices");
  await writeFile(prices, JSON.stringify(rates));
  const a = await record(), b = await record({app:"other"});
  let active = 0, peak = 0;
  const {get,auth} = await source(t, async function* ({from,until}) {
    peak = Math.max(peak, ++active);
    try {
      yield {...a, run:{...a.run, startedAt:from}};
      await new Promise(resolve => setTimeout(resolve, 10));
      yield {...b, run:{...b.run, startedAt:until - 1}};
    } finally { active--; }
  }, {demo:true, rates:prices});
  const path = api + "?window=7d";
  for (const response of await Promise.all([get(path,200,auth), get(path,200,auth)])) {
    const data = JSON.parse(response.body);
    const {from,until} = data.source;
    assert.deepEqual(data, {version:1, demo:true, rates, source:{window:"7d",from,until},
      records:[{...a,run:{...a.run,startedAt:from}}, {...b,run:{...b.run,startedAt:until - 1}}]});
  }
  assert.equal(peak, 1);
  assert.equal(active, 0);
  await writeFile(prices, "private-data");
  assert.deepEqual(JSON.parse((await get(path,422,auth)).body), {error:"rates",window:"7d"});
});

test("workbench rejects invalid, out-of-window or duplicate rows without leaking a partial snapshot", async t => {
  const sample = await record();
  sample.run.spans.find(s=>s.kind==="model").requestId = "11111111-2222-3333-4444-555555555555";
  let read;
  const {get, auth} = await source(t, q => read(q, {...sample, run:{...sample.run, startedAt:q.from}}));
  for (const invalid of [
    (_,r) => [r, {...r,secret:"private"}],
    (_,r) => [r, {...r,flow:{...r.flow,version:2}}],
    (q,r) => [{...r, run:{...r.run, startedAt:q.from-1}}],
    (q,r) => [{...r, run:{...r.run, startedAt:q.until}}],
    () => Promise.reject(new Error("private path")),
    function* (_,r) { yield r; throw new Error("private query"); }
  ]) {
    read = invalid;
    assert.deepEqual(JSON.parse((await get(api,422,auth)).body), {error:"source",window:"24h"});
  }
  for (const traceId of [sample.run.traceId, "f".repeat(32)]) {
    read = (_,r) => [r, {...r,run:{...r.run,traceId}}];
    const response = await get(api + "?window=30d",422,auth);
    assert.deepEqual(JSON.parse(response.body), {error:"duplicate",window:"30d"});
  }
  read = (_,r) => [r];
  assert.equal((await get(api,200,auth)).code, 200);
});

test("workbench stops the iterator at the first excess record or UTF-8 byte budget", async t => {
  const sample = await record({calls:0});
  let fetched, closed;
  const {get, auth} = await source(t, function* ({from,limit}) {
    fetched = 0;
    closed = false;
    try {
      while (fetched < limit) {
        const traceId = (++fetched).toString(16).padStart(32,"0");
        yield {...sample, run:{...sample.run,startedAt:from,traceId}};
      }
    } finally { closed = true; }
  });
  for (const large of [false,true]) {
    if (large) {
      // Distinct step labels contain multibyte characters. Count bytes, not JS code units.
      for (let i=1; i<=20; i++) sample.run.spans.push({kind:"step",status:"ok",startMs:0,durationMs:0,
        id:i.toString(16).padStart(16,"0"),name:"测".repeat(90)+i});
    }
    const result = await get(api + "?window=1h",422,auth);
    assert.deepEqual(JSON.parse(result.body), {error:"limit",window:"1h"});
    assert.equal(closed, true);
    if (large) assert.ok(fetched < 5000);
    else assert.equal(fetched, 10001);
  }
});
