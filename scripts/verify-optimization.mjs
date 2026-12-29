// Run after npm run build. Pass the wheel's Python path to test the installed SDK in isolation.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {verifyOptimization} from "../dist/index.js";

const fixture = JSON.parse(await readFile(new URL("../contracts/context-v1.json", import.meta.url), "utf8"));
function pair(caseId, id) {
  const record = structuredClone(fixture);
  record.run.traceId = id.toString(16).padStart(32, "0");
  return {caseId,record};
}

const tests = [];
function check(name, verdict, edit, goal = "cost") {
  const a = [pair("a",1),pair("b",2)], b = [pair("a",3),pair("b",4)];
  // A small, fully priced reduction. Reverse the second array to exercise pairing by ID.
  b[0].record.run.spans[2].usage.input--;
  const rates = [{provider:"demo", model:"mini", input:2.000001, cached:1, output:4}];
  edit?.(a, b, rates);
  tests.push({name, verdict, args:[a, b.reverse(), rates, goal]});
}

check("price", "observed");
check("same traffic", "not_observed", undefined, "context");
check("less traffic", "observed", (_,b) => {
  const flow = b[0].record.flow;
  flow.events[3].toolIds.pop();
  Object.assign(flow.sources[0], {sentBytes:36, sentCopies:2});
}, "context");
check("same failures", "observed", (a,b) => {
  a[1].record.run.status = b[1].record.run.status = "error";
});
check("swapped outcomes", "regression", (a,b) => {
  a[1].record.run.status = b[0].record.run.status = "error";
});
check("swapped models", "inconclusive", (a,b,rates) => {
  rates.push({...rates[0], model:"other"});
  a[0].record.run.spans[2].model = b[1].record.run.spans[2].model = "other";
});
check("previous cancellation", "inconclusive", a => { a[0].record.run.status = "canceled"; });
check("new cancellation", "regression", (_,b) => { b[0].record.run.status = "canceled"; });
check("unknown", "inconclusive", (_,b) => { b[1].record.run.status = "unknown"; });
check("regression despite gaps", "regression", (_,b) => {
  b[0].record.run.status = "unknown";
  b[1].record.run.status = "error";
  delete b[0].record.run.spans[3].usage;
}, "context");
check("no success", "inconclusive", a => { for (const c of a) c.record.run.status = "error"; });
check("local hit", "inconclusive", (_,b) => {
  const {run,flow} = b[0].record;
  flow.localHits = 1;
  run.spans.push({...run.spans[2], id:"a".repeat(16), usage:{input:0, output:0}});
});
check("no calls in one pair", "inconclusive", (_,b) => {
  b[0].record.run.spans = [];
  b[0].record.flow = {version:1, dropped:0, sources:[], events:[]};
});
check("partial metering", "inconclusive", (_,b) => { delete b[1].record.run.spans[2].usage; });
check("missing split", "inconclusive", (_,b) => { delete b[1].record.run.spans[2].usage.cached; });
check("missing rates", "inconclusive", (_,b,rates) => { rates.length = 0; });
check("partial pricing", "inconclusive", (a,b) => {
  a[0].record.run.spans[2].model = b[0].record.run.spans[2].model = "unpriced";
});
check("free", "not_observed", (_,b,rates) => { Object.assign(rates[0], {input:0,cached:0,output:0}); });
check("dropped", "inconclusive", (_,b) => { b[1].record.run.dropped = 1; });
check("transport error", "inconclusive", (_,b) => {
  const {run,flow} = b[1].record;
  run.spans[2].status = "error";
  flow.events[1].httpStatus = 500;
  flow.transport.errors = 1;
}, "context");
check("tiny reduction", "observed", (a,b,rates) => {
  Object.assign(rates[0], {input:0.000001,output:1e6});
  for (const item of [...a,...b]) item.record.run.spans[2].usage.output = 1e9;
});
check("tool tie", "observed", (a,b) => {
  for (const [index,name] of ["Ａ","𐐀"].entries()) {
    for (const {record} of [a[index],b[index]]) {
      record.run.spans[1].name = record.flow.sources[0].name = name;
      delete record.flow.sources[0].fields;
    }
  }
});
check("extra key", "rejected", a => { a[0].extra = true; });
check("bad goal", "rejected", undefined, "other");
check("unpaired", "rejected", (_,b) => { b.pop(); });
check("duplicate", "rejected", a => { a[1].caseId = a[0].caseId; });
check("scope", "rejected", (_,b) => { b[1].record.run.name = "other"; });
check("replay", "rejected", (a,b) => { b[1].record = a[0].record; });

const program = `
import json, sys
from seikotrace import verify_optimization
results = []
for args in json.load(sys.stdin):
    try:
        results.append(verify_optimization(*args))
    except ValueError:
        results.append("rejected")
json.dump(results, sys.stdout, allow_nan=False)
`;
const python = process.argv[2];
const source = fileURLToPath(new URL("../python/src", import.meta.url));
const results = JSON.parse(execFileSync(python ?? "python3", python ? ["-I","-c",program] : ["-c",program], {
  env:{PATH:process.env.PATH, PYTHONPATH:source}, encoding:"utf8",
  input:JSON.stringify(tests.map(c => c.args)),
}));
assert.equal(results.length, tests.length);
for (const [i,{name, verdict, args}] of tests.entries()) {
  if (verdict === "rejected") {
    assert.throws(() => verifyOptimization(...args), name);
    assert.equal(results[i], verdict, name);
    continue;
  }
  const result = verifyOptimization(...args);
  assert.equal(result.verdict, verdict, name);
  assert.deepEqual(results[i], result, name);
  if (name === "tiny reduction") {
    assert.equal(result.deltaUsd, -1e-12);
    assert.equal(result.perSuccessDeltaUsd, -5e-13);
    assert.equal(result.cases[0].costDeltaUsd, -1e-12);
  }
}
console.log("Verified " + tests.length + " paired optimization results across both SDKs");
