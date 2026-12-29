// Run in verify-workbench.sh's private directory. Only touch synthetic logs here.
import assert from "node:assert/strict";
import {spawn,spawnSync,execFileSync} from "node:child_process";
import {once} from "node:events";
import {appendFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from "node:fs";
import {connect} from "node:net";
import {resolve} from "node:path";
import {createInterface} from "node:readline";
import {pathToFileURL} from "node:url";

const installedModel = pathToFileURL(resolve("node_modules/seikotrace/dist/web/model.js"));
const {snapshot:groupByScope, report} = await import(installedModel);
const read = path => readFileSync(path, "utf8");
const rates = [...JSON.parse(read("service/context.json")).rates, ...JSON.parse(read("demo-rates.json"))];
const apps = ["bundle-agent", "langchain-agent", "langgraph-agent"];
const logs = [
  ["baseline", "optimized", "clipped"].map(mode => read("service/" + mode + ".jsonl")).join(""),
  ...apps.slice(1).map(app => read(app + "-cases.jsonl")),
];
const files = apps.map(app => "demo/" + app + ".jsonl");
const records = logs.flatMap((log, i) => {
  const batch = log.trimEnd().split("\n").map(line => JSON.parse(line));
  assert.equal(batch.length, i === 0 ? 21 : 3);
  for (const {version, run} of batch) {
    assert.deepEqual([version, run.app, run.environment, run.name], [1, apps[i], "demo", "diagnose"]);
  }
  return batch;
});
mkdirSync("demo");
files.forEach((file, i) => writeFileSync(file, logs[i]));
writeFileSync("demo/demo-rates.json", JSON.stringify(rates, null, 2) + "\n");

const web = new URL("../python/src/seikotrace/web/", import.meta.url);
const assets = readdirSync(web).filter(name => /\.(js|css|html)$/.test(name));
for (const name of ["index.html", "engine.js", "app.js", "styles.css"]) assert(assets.includes(name), name);
const get = (url, headers) => fetch(url, {headers, redirect:"error", signal:AbortSignal.timeout(5000)});

async function verify(label, command, args, check) {
  const child = spawn(command, args, {
    stdio:["ignore", "pipe", "inherit"], timeout:20000, killSignal:"SIGKILL",
  });
  const closed = once(child, "close");
  const lines = createInterface({input:child.stdout});
  const stop = () => child.kill("SIGTERM");
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
  for (const signal of signals) process.once(signal, stop);
  let origin;
  try {
    const {value} = await lines[Symbol.asyncIterator]().next();
    const match = /^(http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\/#([a-f0-9]{64})$/.exec(value);
    assert(match, label + " did not print the loopback URL");
    origin = match[1];
    for (const name of assets) {
      const res = await get(origin + "/" + (name === "index.html" ? "" : name));
      assert.equal(res.status, 200, name);
      const type = name.endsWith(".js") ? "javascript" : name.endsWith(".css") ? "css" : "html";
      assert.equal(res.headers.get("content-type")?.split(";")[0], "text/" + type);
      const body = Buffer.from(await res.arrayBuffer());
      assert(body.length && body.equals(readFileSync(new URL(name, web))), "Bad package asset: " + name);
    }
    const api = origin + "/api/snapshot";
    assert.equal((await get(api)).status, 401);
    async function snapshot(status,query="") {
      const response = await get(api+query, {Authorization:"Bearer " + match[2]});
      assert.equal(response.status, status);
      return response.json();
    }
    await check(snapshot);
  } finally {
    stop();
    await closed;
    for (const signal of signals) process.off(signal, stop);
  }
  assert.equal(child.exitCode, 0, label + " did not shut down cleanly");
  const probe = connect(Number(new URL(origin).port), "127.0.0.1");
  try {
    await assert.rejects(once(probe, "connect"), {code:"ECONNREFUSED"});
  } finally {
    probe.destroy();
  }
  console.log(label + ": assets and shutdown OK");
}

async function journals(label, command, args) {
  // Hold back a real run, then append it while the CLI is serving the other 26.
  const live = files.at(-1), log = logs.at(-1);
  const tail = log.lastIndexOf("\n", log.length - 2) + 1;
  writeFileSync(live, log.slice(0, tail));
  await verify(label, command, [...args, "ui", ...files, "--rates", "demo/demo-rates.json", "--demo"], async snapshot=>{
    const expected = {version:1, records, rates, demo:true};
    assert.deepEqual(await snapshot(200), {...expected, records:records.slice(0, -1)});
    appendFileSync(live, log.slice(tail));
    const updated = await snapshot(200);
    assert.deepEqual(updated, expected);
    const {groups} = groupByScope(updated);
    assert.equal(groups.size, 3);
    for (const [scope, rows] of groups) {
      const {metrics, context} = report(rows, updated.rates);
      const [total, ok] = rows[0].run.app === "bundle-agent" ? [21, 12] : [3, 2];
      assert.deepEqual([metrics.runs, metrics.ok, metrics.error], [total, ok, total - ok]);
      assert.equal(context.completeRuns, total);
      assert.equal(metrics.coverage, "full");
      console.log(label + " · " + scope + " · " + ok + "/" + total + " ok · " + metrics.priced + " simulated calls");
    }
    appendFileSync(live, "invalid-record\n");
    assert.deepEqual(await snapshot(422), {error:"journal"});
    writeFileSync(live, log);
    assert.deepEqual(await snapshot(200), expected);
    console.log(label + ": 26 → 27 runs · 422 → restored");
  });
}

const python=".venv/bin/python", db="private/demo.db", prices="demo/demo-rates.json";
await journals("npm", "node_modules/.bin/seikotrace", []);
await journals("wheel", python, ["-I", "-m", "seikotrace"]);

// Both installed SDKs can query the same application-owned store. Keep
// load-test rows separate from the independent applications' own journals.
const script=(input)=>execFileSync(python,["-B","-"],{input,timeout:15000,encoding:"utf8"});
script(`
from example import Store, WINDOW
from contextlib import closing
from time import time_ns
store=Store("private/demo.db")
assert store.seed("demo")==27 and store.seed("demo")==0
now=time_ns()//1000000
with closing(store._connect()) as db:
    plan=db.execute("EXPLAIN QUERY PLAN "+WINDOW,(now-1000,now,10001))
    assert any("runs_by_start" in row[-1] for row in plan)
store._write(dict(version=1,flow=dict(version=1,dropped=0,sources=[],events=[]),
    run=dict(version=1,app="load",environment="demo",name="probe",startedAt=now-172800000,
             traceId=f"{i:032x}",durationMs=0,spans=[],status="ok")) for i in range(1,10002))
`);

async function checkStore(snapshot) {
  const initial=await snapshot(200);
  assert.equal(initial.source.window,"24h");
  assert.equal(initial.demo,true);
  assert.deepEqual(initial.rates,rates);
  const fromApps=initial.records.filter(r=>apps.includes(r.run.app));
  const sort=(a,b)=>a.run.traceId.localeCompare(b.run.traceId);
  assert.deepEqual(fromApps.sort(sort),[...records].sort(sort));
  assert.deepEqual(await snapshot(422,"?window=7d"),{error:"limit",window:"7d"});
  script(`
from example import Store
from seikotrace import create_tracer
t=create_tracer(app="live",on_run_end=Store("private/demo.db").append)
with t.run("append") as run:
    with run.model("probe",provider="demo",model="mini") as model:
        model.set_usage(input=17,output=2)
    run.set_status("ok")
assert t.lost==0
`);
  const recent=await snapshot(200,"?window=1h");
  assert.equal(recent.records.length,initial.records.length+1);
  assert.equal(recent.records.at(-1).run.spans[0].usage.input,17);
  console.log("Indexed SQLite · 10,001 historical rows rejected at 7d · 1h after append:",recent.records.length);
}
await verify("wheel SQLite",python,["-I","example.py","ui",db,prices],checkStore);
await verify("npm SQLite",process.execPath,["read.mjs",db,prices],checkStore);

// The two CLIs consume identical private files, outside the source checkout.
const directory="service/optimization/";
const expected=JSON.parse(read(directory+"report.json"));
for (const [candidate,goal] of [["optimized","verification"],["clipped","regression"]]) {
  const args=["verify",directory+"runs.jsonl","--rates",directory+"rates.json",
    "--cases",directory+"cases.json","--goal","context","--candidate",candidate,"--json"];
  for (const [command,prefix] of [[python,["-I","-m","seikotrace"]],[process.execPath,["node_modules/seikotrace/dist/cli.js"]]]) {
    const output=JSON.parse(execFileSync(command,[...prefix,...args],{encoding:"utf8",timeout:15000}));
    assert.deepEqual(output,expected[goal]);
  }
}
console.log("Paired LangChain runs · installed CLIs matched both SDK verdicts");

// Run both installed commands against the same independent service artifacts.
// Never use the demo's prior verdict as input to the check.
for (const [name,cases,policy,candidate,status,exit] of [
  ["approved","pairs","policy","optimized","pass",0],
  ["overrun","reverse","policy","optimized","fail",1],
  ["quality","cases","single-policy","clipped","fail",1],
  ["partial","cases","policy","clipped","fail",1],
  ["missing","pairs","single-policy","optimized","inconclusive",3],
]) {
  const args=["check",directory+"runs.jsonl","--cases",directory+cases+".json",
    "--rates",directory+"rates.json","--code",directory+"code.json",
    "--policy",directory+policy+".json","--candidate",candidate,"--json"];
  const reports=[];
  for (const [command,prefix] of [[python,["-I","-m","seikotrace"]],[process.execPath,["node_modules/seikotrace/dist/cli.js"]]]) {
    const result=spawnSync(command,[...prefix,...args],{encoding:"utf8",timeout:15000});
    assert.equal(result.status,exit,result.stderr);
    assert.equal(result.stderr,"");
    const report=JSON.parse(result.stdout);
    assert.equal(report.status,status);
    assert.ok(report.code.locations.some(x=>x.kind==="field" && x.name==="read_bundle" &&
      x.field==="modules" && x.file==="src/bundle.ts"));
    assert.doesNotMatch(result.stdout,/traceId|requestId|\/Users\/|\/private\/|\/home\//);
    reports.push(report);
  }
  assert.deepEqual(reports[0],reports[1]);
  const [r]=reports;
  if (name==="overrun") assert.ok(r.violations.some(v=>v.rule==="total_cost"));
  if (name==="quality") assert.deepEqual(r.violations,[{rule:"business",caseId:"transitive-1"}]);
  if (name==="missing" || name==="partial") assert.ok(r.blockers.includes("case_set"));
  if (name==="partial") continue;
  writeFileSync(directory+"check-"+name+".json",JSON.stringify(r,null,2)+"\n",{mode:0o600});
}
console.log("Installed SDKs · CI outcomes, case coverage and source locations matched");
