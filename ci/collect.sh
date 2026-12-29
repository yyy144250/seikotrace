#!/bin/sh
# Collect one side independently. Run from the repository root after npm ci.
set -eu
umask 077
unset CDPATH
case "${2:-optimized}" in optimized|baseline|clipped) ;; *) exit 2;; esac
if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "Usage: sh ci/collect.sh NEW_DIR [optimized|baseline|clipped]" >&2
  exit 2
fi
rev=workspace
if [ -z "$(git status --porcelain --untracked-files=normal)" ]; then rev=$(git rev-parse HEAD); fi
mkdir "$1"
out=$(cd "$1" && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/seikotrace-cost.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
work=$(cd "$work" && pwd -P)
sh scripts/install-service.sh "$work"
cp ci/collect.mjs "$work/app/"
cd "$work/app"
if ! env -i PATH="$PATH" HOME="$work/home" node --experimental-strip-types collect.mjs \
    "$out" "$rev" "${2:-optimized}" 2>"$work/collector.log"; then
  echo 'Agent collection failed. Check service availability, outcome consistency and source markers.' >&2
  exit 2
fi
