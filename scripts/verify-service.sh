#!/bin/sh
# Copy the service outside the checkout to rule out accidental workspace imports.
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d "${TMPDIR:-/tmp}/seikotrace-demo.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
work=$(cd "$work" && pwd -P)
mkdir "$work/app" "$work/home"
npm pack --silent --pack-destination "$work"
for entry in package.json package-lock.json tsconfig.json src test; do
  cp -R "examples/langchain-service/$entry" "$work/app/"
done
cd "$work/app"
npm ci --ignore-scripts --no-audit --no-fund --prefer-offline
npm install --ignore-scripts --no-save --no-audit --no-fund --prefer-offline "$work"/seikotrace-*.tgz
test -d node_modules/seikotrace
test ! -L node_modules/seikotrace
run_local() {
  env -i PATH="$PATH" HOME="$work/home" npm run --silent "$@"
}
run_local typecheck
run_local test
run_local compare -- --json > "$work/result.json"
env -i PATH="$PATH" HOME="$work/home" node -e '
  const result = require(process.argv[1])
  if (result.samples.length !== 7 || result.metering !== "simulated") process.exit(1)
  console.log(result.text)
' "$work/result.json"
run_local context -- --json --save "$work/analysis" > "$work/context.json"
env -i PATH="$PATH" HOME="$work/home" node_modules/.bin/seikotrace context \
  "$work/analysis/baseline.jsonl" --json > "$work/replay.json"
env -i PATH="$PATH" HOME="$work/home" node --input-type=module - "$work" <<'NODE'
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
const path = process.argv[2]
const raw = readFileSync(path+"/context.json","utf8")
const result = JSON.parse(raw)
const {before,after} = result.comparison
assert.deepEqual(before,JSON.parse(readFileSync(path+"/replay.json","utf8")))
assert.equal(raw,readFileSync(path+"/analysis/context.json","utf8"))
assert.doesNotMatch(raw,/fixture-|traceId|toolId|growthBytes|limitBytes/)
assert.deepEqual([before.ok,after.ok,before.runs,after.runs],[6,6,9,9])
assert.deepEqual([before.reviewBytes,after.reviewBytes],[171444,1185])
assert.equal(before.tools[0].priority,"review")
assert.ok(after.tools.every(row=>row.priority!=="review"))
assert.deepEqual([before.tools[0].fields[0].reviewCompactBytes,after.tools[0].fields[0].reviewCompactBytes],[171336,885])
assert.equal(result.regression.verdict,"regression")
assert.equal(result.comparison.verdict,"observed")
console.log("context checks passed · 21 runs · packed CLI replay matched")
NODE

# Independent optimization replay. Keep these runs separate from the original 21.
demo="$work/analysis/optimization"
revision=${SEIKOTRACE_REVISION:-workspace}
env -i PATH="$PATH" HOME="$work/home" SEIKOTRACE_REVISION="$revision" \
  npm run --silent optimization -- --json --save "$demo" > "$work/optimization.json"
for candidate in optimized clipped; do
  env -i PATH="$PATH" HOME="$work/home" node_modules/.bin/seikotrace verify "$demo/runs.jsonl" \
    --cases "$demo/cases.json" --rates "$demo/rates.json" --candidate "$candidate" --goal context --json > "$work/$candidate.json"
done
env -i PATH="$PATH" HOME="$work/home" node --input-type=module - "$work" "$revision" <<'NODE'
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {checkRegression,createJournal,diagnoseCost,locateCode,verifyOptimization} from "seikotrace"
const root = process.argv[2]
const path = root+"/analysis/optimization/"
const raw = readFileSync(path+"report.json","utf8")
assert.equal(raw,readFileSync(root+"/optimization.json","utf8"))
assert.doesNotMatch(raw,/fixture-|traceId|toolId|growthBytes|limitBytes/)
const {metering,rates,diagnosis,verification,regression} = JSON.parse(raw)
assert.equal(metering,"simulated")
assert.deepEqual(rates,JSON.parse(readFileSync(path+"rates.json","utf8")))
assert.deepEqual(verification,JSON.parse(readFileSync(root+"/optimized.json","utf8")))
assert.deepEqual(regression,JSON.parse(readFileSync(root+"/clipped.json","utf8")))
const cases = JSON.parse(readFileSync(path+"cases.json","utf8"))
assert.equal(cases.length,10)
assert.deepEqual(cases.filter(c=>c.clipped).map(c=>c.caseId),["transitive-1"])
assert.doesNotMatch(readFileSync(path+"runs.jsonl","utf8"),/fixture-|growthBytes|limitBytes|caseId/)
const rows = new Map()
for await (const record of createJournal(path+"runs.jsonl").read()) {
  assert(!rows.has(record.run.traceId))
  rows.set(record.run.traceId,record)
}
assert.equal(rows.size,21)
const code = JSON.parse(readFileSync(path+"code.json","utf8"))
assert.deepEqual(code.traceIds,[...rows.keys()])
const {revision,locations} = locateCode([...rows.values()],code)
assert.equal(revision,process.argv[3])
assert.deepEqual(locations.map(l=>[l.kind,l.name,l.field,l.runs]),[
  ["field","read_bundle","modules",21],
  ["step","model_request",undefined,21],
  ["tool","read_budget",undefined,21],
  ["tool","read_bundle",undefined,21],
  ["tool","read_importers",undefined,5],
])
console.log("source checks passed · 5 locations matched across 21 runs")
const group = mode => cases.filter(c=>c[mode]).map(c=>{
  const record = rows.get(c[mode])
  assert(rows.delete(c[mode]))
  return {caseId:c.caseId,record}
})
const baseline = group("baseline"), optimized = group("optimized"), clipped = group("clipped")
assert.deepEqual([baseline.length,optimized.length,clipped.length,rows.size],[10,10,1,0])
assert.deepEqual(diagnosis,diagnoseCost(optimized.map(c=>c.record),baseline.map(c=>c.record),rates))
assert.deepEqual(verification,verifyOptimization(baseline,optimized,rates,"context"))
assert.deepEqual(regression,verifyOptimization(baseline.filter(c=>c.caseId===clipped[0].caseId),clipped,rates,"context"))
assert.deepEqual([verification.before.ok,verification.after.ok,regression.after.ok],[10,10,0])
assert.deepEqual([diagnosis.volumeUsd,diagnosis.unitUsd],[0,0.21187])
assert.equal(diagnosis.tools[0].field.reviewCompactBytes,190480)
// Reproduce the workbench's paired export before any UI script can overwrite it.
const read = file=>readFileSync(path+file,"utf8")
const pairs = cases.map(({caseId,baseline,optimized})=>({caseId,baseline,optimized}))
const ids = new Set(pairs.flatMap(c=>[c.baseline,c.optimized]))
const sample = read("runs.jsonl").trimEnd().split("\n").map(line=>JSON.parse(line)).filter(r=>ids.has(r.run.traceId))
assert.equal(sample.length,20)
assert.equal(read("paired.jsonl"),sample.map(r=>JSON.stringify(r)+"\n").join(""))
assert.equal(read("pairs.json"),JSON.stringify(pairs,null,2)+"\n")
assert.deepEqual(JSON.parse(read("reverse.json")),pairs.map(({caseId,baseline,optimized})=>({
  caseId,baseline:optimized,optimized:baseline,
})))
const policy = JSON.parse(read("policy.json")), singlePolicy = JSON.parse(read("single-policy.json"))
assert.deepEqual(policy,{version:1,minPairs:10,maxCostBps:500,maxInputBps:500,maxReviewBps:500,
  maxCaseCostBps:1000,caseIds:pairs.map(c=>c.caseId)})
assert.deepEqual(singlePolicy,{...policy,minPairs:1,caseIds:["transitive-1"]})
assert.equal(checkRegression(baseline,optimized,rates,policy).status,"pass")
const reverse = checkRegression(optimized,baseline,rates,policy)
assert.equal(reverse.status,"fail")
assert.ok(reverse.violations.some(v=>v.rule==="total_cost"))
const single = checkRegression(baseline.filter(c=>c.caseId===clipped[0].caseId),clipped,rates,singlePolicy)
assert.equal(single.status,"fail")
assert.deepEqual(single.violations,[{rule:"business",caseId:"transitive-1"}])
console.log("regression checks passed · accepted optimization, rejected cost and business regressions")
console.log("optimization checks passed · 10 pairs and 1 regression · packed SDK replay matched")
NODE

# Let the workbench check reuse this package and both experiments.
if [ -n "${SEIKOTRACE_WORKBENCH_OUT:-}" ]; then
  cp "$work"/seikotrace-*.tgz "$SEIKOTRACE_WORKBENCH_OUT/"
  cp -R "$work/analysis" "$SEIKOTRACE_WORKBENCH_OUT/service"
fi
