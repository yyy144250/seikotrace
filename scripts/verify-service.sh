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
