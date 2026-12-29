// Run after npm run build. An explicit Python path tests the installed wheel in isolation.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {diagnoseCost} from "../dist/index.js";

const fixture = JSON.parse(await readFile(new URL("../contracts/context-v1.json", import.meta.url), "utf8"));
function sample(start, count) {
  return Array.from({length:count}, (_, index) => {
    const record = structuredClone(fixture);
    record.run.traceId = (start + index).toString(16).padStart(32, "0");
    return record;
  });
}

function grow({run,flow}, size = 2048) {
  run.spans[2].usage.input += 100;
  run.spans[1].outputBytes = size;
  Object.assign(flow.sources[0], {bytes:size, preparedBytes:2*size, sentBytes:3*size,
    fields:[{name:"rows", bytes:size-9}]});
}

const cases = [];
function check(name, edit, invalid = false) {
  const before = sample(1, 10), after = sample(11, 13);
  const rates = [{provider:"demo", model:"mini", input:2.001001, cached:1, output:4}];
  edit(before, after, rates);
  cases.push({name, invalid, args:[before, after, rates]});
}

check("volume", () => {});
check("empty", (a,b) => { a.length = b.length = 0; });
check("small", a => { a.length = 9; });
check("duplicate", (_,b) => b.forEach(row => grow(row)));
check("carry", (_,b) => {
  for (const row of b) {
    grow(row);
    const {run,flow} = row;
    run.spans.push({...run.spans[3], id:"a".repeat(16)});
    flow.transport = {attempts:3, returned:3, errors:0};
    flow.events[3].toolIds.pop();
    flow.events.push({...flow.events[3], requestIndex:3});
    flow.sources[0].sentRequests = 3;
    delete flow.sources[0].fields;
  }
});
check("concentrated", (_,b) => b.forEach((row,i) => grow(row, i ? 2048 : 90000)));
check("context", (_,b) => { grow(b[0]); b[1].flow.events[1].unknown = 1; });
check("local cache", (_,b) => {
  b[0].flow.localHits = 1;
  b[0].run.spans.push({...b[0].run.spans[2], id:"a".repeat(16), usage:{input:0,output:0,cached:0}});
});
check("outcomes", (_,b) => { b[0].run.status = "unknown"; b[1].run.spans[2].status = "error"; });
check("mix and stages", (_,b,rates) => {
  rates.push({...rates[0], model:"other", input:7.432101});
  b[0].run.spans[2].model = "other";
  delete b[1].run.spans[2].parentId;
  b[2].run.spans[0].name = "另一步";
});
check("missing split", (_,b) => { delete b[0].run.spans[2].usage.cached; });
check("flat input", (_,b,rates) => {
  rates[0].cached = rates[0].input;
  delete b[0].run.spans[2].usage.cached;
});
check("partial", (_,b) => { delete b[0].run.spans[2].usage; b[1].run.dropped = 1; });
check("unknown", (_,b,rates) => { rates.length = 0; });
check("free", (_,b,rates) => { Object.assign(rates[0], {input:0,cached:0,output:0}); });
check("tiny difference", (a,b,rates) => {
  Object.assign(rates[0], {input:0.000001,output:1e6});
  for (const row of [...a,...b]) row.run.spans[2].usage.output = 1e9;
  b[0].run.spans[2].usage.input++;
});
check("replayed trace", (a,b) => { b[0] = a[0]; }, true);
check("replayed request", (a,b) => {
  a[0].run.spans[2].requestId = b[1].run.spans[3].requestId = "12345678-1234-1234-1234-123456789abc";
}, true);
check("scope", (_,b) => { for (const row of b) row.run.name = "other"; }, true);
check("invalid counter", (_,b) => { b[0].flow.sources[0].sentBytes++; }, true);
check("duplicate rate", (_,b,rates) => rates.push(rates[0]), true);

const program = `
import json, sys
from seikotrace import diagnose_cost
results = []
for args in json.load(sys.stdin):
    try:
        results.append(diagnose_cost(*args))
    except ValueError:
        results.append("rejected")
json.dump(results, sys.stdout, allow_nan=False)
`;
const python = process.argv[2];
const source = fileURLToPath(new URL("../python/src", import.meta.url));
const results = JSON.parse(execFileSync(python ?? "python3", python ? ["-I","-c",program] : ["-c",program], {
  env:{PATH:process.env.PATH, PYTHONPATH:source}, encoding:"utf8",
  input:JSON.stringify(cases.map(c => c.args)),
}));
assert.equal(results.length, cases.length);
for (const [i,{name, invalid, args}] of cases.entries()) {
  if (invalid) {
    assert.throws(() => diagnoseCost(...args), name);
    assert.equal(results[i], "rejected", name);
  } else {
    assert.deepEqual(results[i], diagnoseCost(...args), name);
  }
}
console.log("Verified " + cases.length + " cost diagnosis cases across both SDKs");
