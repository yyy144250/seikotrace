"""Run with an isolated Python interpreter from a wheel installation."""

import json
from pathlib import Path
import sys

from seikotrace import Journal, analyze_context, compare_context


work = Path(sys.argv[1])
rates = json.load(sys.stdin)
record, = Journal(work / "node.jsonl").read()
summary = analyze_context([record], rates)
result = {"node": dict(record=record, metrics=summary["metrics"], reviewBytes=summary["reviewBytes"])}
for app in sys.argv[2:]:
    cases = json.loads((work / f"{app}.json").read_text("utf-8"))
    journal = Journal(work / f"{app}.jsonl")
    for key in ("baseline", "optimized", "clipped"):
        journal.append(cases[key])
    result[app] = {"summary": analyze_context(journal.read(), rates)}
    for key in ("optimized", "clipped"):
        result[app][key] = compare_context(cases["baseline"], cases[key], rates)

print(json.dumps(result))
