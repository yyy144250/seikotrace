#!/bin/sh
# Run from the checkout with uv. For a cached, offline build, set UV_OFFLINE=1
# and UV_NO_BUILD_ISOLATION=1 with setuptools>=77 in the UV_PYTHON environment.
set -eu
unset CDPATH
cd "$(dirname "$0")/.."
root=$(pwd -P)

usage() {
  echo "Usage: $0 [langchain-agent] [langgraph-agent]" >&2
  exit 2
}
if [ "$#" -eq 0 ]; then
  set -- langchain-agent langgraph-agent
fi
[ "$#" -le 2 ] && [ "$1" != "${2-}" ] || usage
for app do
  case "$app" in
    langchain-agent|langgraph-agent) ;;
    *) usage ;;
  esac
done
for app do
  for file in app.py requirements.txt; do
    if [ ! -f "examples/python/$app/$file" ]; then
      echo "Missing examples/python/$app/$file" >&2
      exit 1
    fi
  done
done

python=${UV_PYTHON:-3.12}
tmp=$(cd "${TMPDIR:-/tmp}" && pwd -P)
case "$tmp/" in
  "$root/"*) echo "Choose a TMPDIR outside the checkout" >&2; exit 1 ;;
esac
work=$(mktemp -d "$tmp/seikotrace-python.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
uv build --wheel --python "$python" --out-dir "$work/dist" python
wheel=
for file in "$work"/dist/seikotrace-*.whl; do
  test -z "$wheel" && test -f "$file" || exit 1
  wheel=$file
done

for app do
  example="$root/examples/python/$app"
  mkdir -p "$work/$app/home"
  cp "$example/app.py" "$example/requirements.txt" "$work/$app/"
  uv venv --no-project --python "$python" "$work/$app/.venv"
  (
    cd "$work/$app"
    uv pip install --python .venv/bin/python --strict "$wheel" -r requirements.txt
    run_local() {
      env -i HOME="$work/$app/home" PATH="$work/$app/.venv/bin:/usr/bin:/bin" \
        .venv/bin/python -I "$@"
    }
    run_local app.py > "$work/$app.json"
    run_local - "$app" "$work/$app.json" <<'PY'
import json
from pathlib import Path
import sys

import seikotrace

assert Path(seikotrace.__file__).resolve().is_relative_to(Path(sys.prefix).resolve())
app, path = sys.argv[1:]
cases = json.loads(Path(path).read_text(encoding="utf-8"))
out = Path(path).parent
rates = [dict(provider="demo", model="mini", input=2, cached=2, output=4)]
(out / "demo-rates.json").write_text(json.dumps(rates), encoding="utf-8")
expected = {"baseline": "ok", "optimized": "ok", "clipped": "error"}
assert cases.keys() == expected.keys()
for mode, status in expected.items():
    run = cases[mode]["run"]
    assert (run["app"], run["status"]) == (app, status)
    assert cases[mode]["flow"]["transport"] == {"attempts": 3, "returned": 3, "errors": 0}
    seikotrace.Journal(out / f"{app}-{mode}.jsonl").append(cases[mode])
    seikotrace.Journal(out / f"{app}-cases.jsonl").append(cases[mode])
    assert not run.get("dropped") and not cases[mode]["flow"]["dropped"]
for mode, verdict in [("optimized", "observed"), ("clipped", "regression")]:
    report = seikotrace.compare_context(cases["baseline"], cases[mode], rates)
    assert report["verdict"] == verdict
    (out / f"{app}-{mode}-report.json").write_text(
        json.dumps({"metering": "simulated", "comparison": report}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
print(f"{app}: verified 3 runs from installed wheel")
PY
    {
      echo "$app · 本机模拟模型与演示计量，不能用于真实账单"
      run_local -m seikotrace summary "$work/$app-baseline.jsonl" --rates "$work/demo-rates.json"
      for variant in optimized clipped; do
        echo "baseline → $variant"
        run_local -m seikotrace compare "$work/$app-baseline.jsonl" "$work/$app-$variant.jsonl" \
          --rates "$work/demo-rates.json"
      done
    } > "$work/$app.txt"
    cat "$work/$app.txt"
  )
done

if [ "${SEIKOTRACE_INTEROP:-0}" = 1 ]; then
  node scripts/verify-diagnosis.mjs "$work/$1/.venv/bin/python"
  node scripts/verify-optimization.mjs "$work/$1/.venv/bin/python"
  node scripts/verify-regression.mjs "$work/$1/.venv/bin/python"
  node scripts/verify-interop.mjs "$work/$1/.venv/bin/python" "$work" "$@"
fi
mkdir -p artifacts/python
cp "$wheel" "$work"/*.json "$work"/*.txt artifacts/python/
for app do
  for mode in cases baseline optimized clipped; do
    install -m 600 "$work/$app-$mode.jsonl" artifacts/python/
  done
done

if [ -n "${SEIKOTRACE_WORKBENCH_OUT:-}" ]; then
  cp "$wheel" "$work"/*-cases.jsonl "$work/demo-rates.json" "$SEIKOTRACE_WORKBENCH_OUT/"
fi
