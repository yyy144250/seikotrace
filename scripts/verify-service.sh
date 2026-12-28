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

# Let the workbench check reuse this exact package and its 21 recordings.
if [ -n "${SEIKOTRACE_WORKBENCH_OUT:-}" ]; then
  cp "$work"/seikotrace-*.tgz "$SEIKOTRACE_WORKBENCH_OUT/"
  cp -R "$work/analysis" "$SEIKOTRACE_WORKBENCH_OUT/service"
fi
