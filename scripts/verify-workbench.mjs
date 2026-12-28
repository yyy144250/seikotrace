// Run in verify-workbench.sh's private directory. Only touch synthetic logs here.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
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

async function verify(label, command, args) {
  // Hold back a real run, then append it while the CLI is serving the other 26.
  const live = files.at(-1), log = logs.at(-1);
  const tail = log.lastIndexOf("\n", log.length - 2) + 1;
  writeFileSync(live, log.slice(0, tail));
  const child = spawn(command, [...args, "ui", ...files, "--rates", "demo/demo-rates.json", "--demo"], {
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
    async function snapshot(status) {
      const response = await get(api, {Authorization:"Bearer " + match[2]});
      assert.equal(response.status, status);
      return response.json();
    }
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
  console.log(label + ": 26 → 27 runs · 422 → restored · assets and shutdown OK");
}

await verify("npm", "node_modules/.bin/seikotrace", []);
await verify("wheel", ".venv/bin/python", ["-I", "-m", "seikotrace"]);
