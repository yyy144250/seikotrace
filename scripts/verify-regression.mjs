// Run after npm run build. Pass an installed wheel's Python executable for isolated checks.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {checkRegression, locateCode} from "../dist/index.js";

const fixture = JSON.parse(await readFile(new URL("../contracts/context-v1.json", import.meta.url), "utf8"));
function record(id) {
  const item = structuredClone(fixture);
  item.run.traceId = id.toString(16).padStart(32, "0");
  return item;
}
const tests = [];
const request = "12345678-1234-1234-1234-123456789abc";
const tool = {kind:"tool", name:"lookup", file:"src/search.ts", line:1, symbol:"Tools.lookup"};
const field = {...tool, kind:"field", field:"rows", line:10_000_000};
const step = {...tool, kind:"step", name:"check", file:"src/check.py", symbol:"check"};
function locate(name, expected, edit, encode = JSON.stringify) {
  const records = [record(2), record(1)];
  delete records[0].flow.sources[0].fields;
  const {app, environment, name:operation} = fixture.run;
  const map = {version:1, app, environment, name:operation, revision:"workspace",
    traceIds:records.map(r => r.run.traceId), entries:[tool, step, field]};
  edit?.(records, map);
  tests.push({name, api:"locate", expected, args:[records, encode(map)]});
}

// Count distinct runs, retain missing labels and match only the requested trace subset.
locate("matching labels", [1,2,2], undefined, map => map);
locate("subset", [1,1], (rows,map) => {
  rows.shift();
  map.entries.shift();
  map.revision = "a".repeat(40);
});
locate("no match", [], (_,map) => {
  map.entries = [{...tool, name:"unused"}];
  map.revision = "b".repeat(64);
});
locate("unbound run", "rejected", (_,map) => map.traceIds.pop());
locate("scope mismatch", "rejected", (rows) => { rows[0].run.app = "other"; });
locate("duplicate run", "rejected", rows => { rows[1] = rows[0]; });
locate("duplicate request", "rejected", rows => {
  for (const row of rows) row.run.spans[2].requestId = request;
});
locate("duplicate label", "rejected", (_,map) => map.entries.push({...tool, line:2}));
locate("too many entries", "rejected", (_,map) => {
  map.entries = Array.from({length:513}, (_,i) => ({...tool, name:"tool" + i}));
});
locate("oversized map", "rejected", undefined, map => JSON.stringify(map).padEnd(1_048_576));
locate("unknown version", "rejected", (_,map) => { map.version = true; });
locate("extra member", "rejected", (_,map) => { map.source = "invalid"; });
locate("rounded source line", "rejected", undefined,
  map => JSON.stringify(map).replace('"line":1', '"line":1.0000000000000001'));
locate("duplicate line key", "rejected", undefined,
  map => JSON.stringify(map).replace('"line":1', '"l\\u0069ne":2,"line":1'));
for (const file of ["/tmp/main.ts", "../main.ts", "a\\b.py", "src/sk-private.js", "data.json"]) {
  locate("unsafe path " + file, "rejected", (_,map) => { map.entries[0] = {...tool, file}; });
}
for (const line of [0, 10_000_001, 1.5, true]) {
  locate("invalid line " + line, "rejected", (_,map) => { map.entries[0] = {...tool, line}; });
}

function check(name, expected, edit, encode = p => p) {
  const a = [{caseId:"a", record:record(1)}, {caseId:"b", record:record(2)}];
  const b = [{caseId:"a", record:record(3)}, {caseId:"b", record:record(4)}];
  const rates = [{provider:"demo", model:"mini", input:1, cached:1, output:0}];
  const policy = {version:1, minPairs:2, maxCostBps:0, caseIds:["b","a"]};
  edit?.(a,b,rates,policy);
  tests.push({name, api:"check", expected, args:[a, b.reverse(), rates, encode(policy)]});
}
check("steady cost", "pass");
check("inclusive five percent", "pass", (_,b,rates,p) => {
  Object.assign(p, {maxCostBps:500, maxCaseCostBps:500, maxInputBps:500, maxReviewBps:0});
  for (const row of b) row.record.run.spans[2].usage.input += 11; // 220 to 231
}, JSON.stringify);
check("total and case caps", "fail", (_,b,rates,p) => {
  Object.assign(p, {maxCaseCostBps:0, maxInputBps:0});
  for (const row of b) row.record.run.spans[2].usage.input++;
});
check("hidden case overrun", "fail", (_,b,rates,p) => {
  p.maxCaseCostBps = 0;
  b[0].record.run.spans[2].usage.input++;
  b[1].record.run.spans[2].usage.input--;
});
check("zero baseline", "fail", (a,_,rates) => {
  for (const row of a) {
    for (const span of row.record.run.spans.slice(2)) Object.assign(span.usage, {output:0, reasoning:0});
  }
  Object.assign(rates[0], {input:0, cached:0, output:1});
});
check("one trillionth increase", "fail", (a,b,rates) => {
  Object.assign(rates[0], {input:1e6, cached:1e6, output:0.000001});
  for (const row of [...a,...b]) row.record.run.spans[2].usage.input = 1e9;
  b[0].record.run.spans[2].usage.output++;
});
check("extra copies", "fail", (_,b,rates,p) => {
  p.maxReviewBps = 0;
  const flow = b[0].record.flow;
  flow.events[3].toolIds.push(flow.sources[0].toolId);
  Object.assign(flow.sources[0], {sentCopies:4, sentBytes:72});
});
check("missing transport", "inconclusive", (_,b,rates,p) => {
  p.maxReviewBps = 0;
  delete b[0].record.flow.transport;
});
check("missing cases", "inconclusive", (_,b,rates,p) => {
  Object.assign(p, {minPairs:500, caseIds:["a","c"]});
});
check("unknown outcome", "inconclusive", (_,b) => { b[0].record.run.status = "unknown"; });
check("business loss despite missing prices", "fail", (_,b,rates,p) => {
  b[0].record.run.status = "canceled";
  b[1].record.run.status = "error";
  rates.length = 0;
  p.minPairs++;
});
check("replayed request", "rejected", (a,b) => {
  a[0].record.run.spans[2].requestId = b[0].record.run.spans[3].requestId = request;
});
check("unpaired case", "rejected", (_,b) => b.pop());
check("duplicate case", "rejected", (a,b) => { a[1].caseId = b[1].caseId = "a"; });
check("untrusted report", "rejected", (a) => { a[0].report = {status:"pass"}; });
check("extra rate key", "rejected", (_,b,rates) => { rates[0].extra = true; });
check("oversized policy", "rejected", undefined, p => JSON.stringify(p).padEnd(1_048_577));
check("max policy size", "pass", undefined, p => JSON.stringify(p).padEnd(1_048_576));
for (const value of ["1e-400", "499.9999999999999999", "9007199254740993", "1e999"]) {
  check("lossy limit " + value, "rejected", undefined,
    p => JSON.stringify(p).replace('"maxCostBps":0', '"maxCostBps":' + value));
}
check("exact exponents", "pass", undefined, () => '{"version":1.0,"minPairs":20e-1,"maxCostBps":0E+5}');
check("duplicate policy key", "rejected", undefined, p => '{"maxCostBps":900,' + JSON.stringify(p).slice(1));
for (const patch of [{minPairs:0}, {minPairs:501}, {maxCostBps:-1}, {maxCostBps:1_000_001},
  {maxInputBps:1.2}, {maxReviewBps:false}, {caseIds:["a","a"]}, {caseIds:["a".repeat(32)]}, {status:"pass"}]) {
  check("bad policy " + JSON.stringify(patch), "rejected", (_,b,rates,p) => Object.assign(p, patch));
}

const program = `
import json, sys
from seikotrace import check_regression, locate_code
apis = {"check": check_regression, "locate": locate_code}
results = []
for api, args in json.load(sys.stdin):
    try:
        results.append(apis[api](*args))
    except ValueError:
        results.append("rejected")
json.dump(results, sys.stdout, allow_nan=False)
`;
const python = process.argv[2];
const source = fileURLToPath(new URL("../python/src", import.meta.url));
const results = JSON.parse(execFileSync(python ?? "python3", python ? ["-I","-c",program] : ["-c",program], {
  env:{PATH:process.env.PATH, PYTHONPATH:source}, encoding:"utf8",
  input:JSON.stringify(tests.map(t => [t.api, t.args])),
}));
assert.equal(results.length, tests.length);
for (const [i,{name, api, expected, args}] of tests.entries()) {
  const run = api === "locate" ? locateCode : checkRegression;
  if (expected === "rejected") {
    assert.throws(() => run(...args), name);
    assert.equal(results[i], expected, name);
    continue;
  }
  const result = run(...args);
  assert.deepEqual(api === "locate" ? result.locations.map(r => r.runs) : result.status, expected, name);
  assert.deepEqual(results[i], result, name);
}
console.log("Verified " + tests.length + " code location and regression cases across both SDKs");
