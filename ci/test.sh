#!/bin/sh
# Local canaries. Use two independently collected identical strategies for the passing control.
set -eu
umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/seiko-canary.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
work=$(cd "$work" && pwd -P)
collect() {
  sh ci/collect.sh "$work/$1" "$2"
}
collect reference optimized
collect unchanged optimized
collect overrun baseline
collect clipped clipped
check() {
  code=0
  base=$(node -p 'require(process.argv[1]).revision' "$work/reference/code.json")
  GITHUB_ACTIONS=true GITHUB_STEP_SUMMARY="$work/summary.md" node ci/compare.mjs "$work/reference" "$work/$1" "$base" "$base" > "$work/$1.md" || code=$?
  cat "$work/$1.md"
  test "$code" = "$2"
}
check unchanged 0
check overrun 1
grep -q 'read_bundle.modules' "$work/overrun.md"
grep -q 'total_cost' "$work/overrun.md"
check clipped 1
test "$(grep -c '^- business · transitive-' "$work/clipped.md")" = 5
grep -Eq '^::warning file=examples/langchain-service/src/bundle.ts,line=[1-9][0-9]*,title=SeikoTrace::.*read_bundle.modules' "$work/overrun.md"
if grep -q '^::warning' "$work/unchanged.md" "$work/clipped.md" "$work/summary.md"; then exit 1; fi
