"""Join explicit, revision-bound source locations to observed v1 labels."""

import re
from collections import Counter

from ._configuration import _version_one
from .contract import (_SECRET, _array, _check, _count, _identifier, _record,
                       parse_context_record, valid_key, valid_name)


_EXTENSIONS = {"ts", "tsx", "js", "mjs", "cjs", "jsx", "py", "go", "rs", "java",
               "kt", "rb", "php", "cs", "swift", "scala"}


def _entry(raw):
    row = _record(raw, "kind name file line symbol", "field")
    kind, name = row["kind"], row["name"]
    _check(type(kind) is str and kind in ("tool", "step", "field") and valid_key(name))
    _check(valid_key(row.get("field")) if kind == "field" else "field" not in row)
    _check(_count(row["line"], 10_000_000) and row["line"] > 0)
    symbol, path = row["symbol"], row["file"]
    _check(type(symbol) is str and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.]{0,95}", symbol)
           and ".." not in symbol and not symbol.endswith(".") and not _SECRET.search(symbol))
    _check(type(path) is str and len(path) <= 240 and ".." not in path and not _SECRET.search(path))
    _check(path.rpartition(".")[2] in _EXTENSIONS and "." in path)
    for part in path.split("/"):
        _check(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}", part) and not part.endswith("."))
    return (kind, name, row.get("field", "")), row


def _manifest(value):
    data = _version_one(value, "app environment name revision traceIds entries")
    scope = data["app"], data["environment"], data["name"]
    _check(valid_key(scope[0]) and valid_key(scope[1]) and valid_name(scope[2]))
    revision = data["revision"]
    _check(type(revision) is str and re.fullmatch(r"workspace|[a-f0-9]{40}|[a-f0-9]{64}", revision))
    traces = set()
    for key in _array(data["traceIds"], 10_000):
        _check(_identifier(key, 32) and key not in traces)
        traces.add(key)
    entries = {}
    for item in _array(data["entries"], 512):
        identity, row = _entry(item)
        _check(identity not in entries)
        entries[identity] = row
    _check(traces and entries)
    return scope, revision, traces, entries


def locate_code(records, code_map):
    """Count matching runs per exact tool, step and sampled field without reading source files."""
    try:
        scope, revision, traces, entries = _manifest(code_map)
        counts, requests = Counter(), set()
        rows = _array(records, 10_000)
        _check(rows)
        for raw in rows:
            item = parse_context_record(raw)
            run = item["run"]
            _check((run["app"], run["environment"], run["name"]) == scope)
            _check(run["traceId"] in traces)
            traces.remove(run["traceId"])
            observed = set()
            for span in run["spans"]:
                if "requestId" in span:
                    _check(span["requestId"] not in requests)
                    requests.add(span["requestId"])
                if span["kind"] != "model" and valid_key(span["name"]):
                    observed.add((span["kind"], span["name"], ""))
            for source in item["flow"]["sources"]:
                for field in source.get("fields", ()):
                    observed.add(("field", source["name"], field["name"]))
            counts.update(observed)
    except (ValueError, RecursionError):
        raise ValueError("Invalid code map or context records") from None

    locations, missing = [], []
    for key, runs in sorted(counts.items()):
        if key in entries:
            locations.append(dict(entries[key], runs=runs))
        else:
            kind, name, field = key
            label = dict(kind=kind, name=name)
            if field:
                label["field"] = field
            missing.append(label)
    return dict(revision=revision, locations=locations, missing=missing)
