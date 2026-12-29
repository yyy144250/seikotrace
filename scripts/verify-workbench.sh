#!/bin/sh
# Exercise both packaged UIs in fresh, SDK-only installations outside the checkout.
set -eu
unset CDPATH
cd "$(dirname "$0")/.."
root=$(pwd -P)
tmp=$(cd "${TMPDIR:-/tmp}" && pwd -P)
case "$tmp/" in
  "$root/"*) echo "Choose a TMPDIR outside the checkout" >&2; exit 1 ;;
esac
umask 077
work=$(mktemp -d "$tmp/seikotrace-workbench.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

SEIKOTRACE_WORKBENCH_OUT="$work" sh scripts/verify-service.sh
SEIKOTRACE_WORKBENCH_OUT="$work" sh scripts/verify-python.sh
(
  cd "$work"
  mkdir home
  npm install --prefix . --ignore-scripts --no-save --no-audit --no-fund ./seikotrace-*.tgz
  uv venv --no-project --python "${UV_PYTHON:-3.12}" .venv
  uv pip install --python .venv/bin/python --strict ./seikotrace-*.whl
  cp "$root/examples/sqlite-workbench/example.py" "$root/examples/sqlite-workbench/read.mjs" .
  env -i PATH="$PATH" HOME="$work/home" node "$root/scripts/verify-workbench.mjs"
)
mkdir -p artifacts/workbench
install -m 600 "$work"/demo/* artifacts/workbench/
echo 'Replay with: node dist/cli.js ui artifacts/workbench/bundle-agent.jsonl artifacts/workbench/langchain-agent.jsonl artifacts/workbench/langgraph-agent.jsonl --rates artifacts/workbench/demo-rates.json --demo'
mkdir -p artifacts/optimization
install -m 600 "$work"/service/optimization/* artifacts/optimization/
node scripts/verify-optimization-dom.mjs
echo 'Replay cost optimization with: sh scripts/demo-workbench.sh optimization'
