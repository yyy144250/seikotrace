"""Validate and detach SeikoTrace v1 JSON. Keep the wire keys in camelCase."""

from __future__ import annotations

import re


_MAX_COUNT = 10**9
_MAX_BYTES = 2 * 1024 * 1024
_SECRET = re.compile(r"(?:^|[^a-z0-9])(?:sk-|bearer |authorization:)|[0-9a-f]{64}", re.I | re.ASCII)
_KEY = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}")
_REQUEST_ID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
_TOTALS = ("preparedCopies", "preparedRequests", "preparedBytes",
           "sentCopies", "sentRequests", "sentBytes")
# Names inherited from Object.prototype are unavailable to the JS field sampler.
_RESERVED = {"prototype", "constructor", "hasOwnProperty", "isPrototypeOf",
             "propertyIsEnumerable", "toLocaleString", "toString", "valueOf"}


def valid_key(value: object) -> bool:
    return type(value) is str and _KEY.fullmatch(value) is not None and not _SECRET.search(value)


def valid_name(value: object) -> bool:
    return (
        type(value) is str and 1 <= len(value) <= 96
        and value[0] not in " /" and value[-1] not in " /"
        and all(c.isalnum() or c in "._: /-" for c in value)
        and not any(part in value for part in ("..", "//", ":/"))
        and not _SECRET.search(value)
    )


def valid_field_label(value: object) -> bool:
    return valid_key(value) and value not in _RESERVED


def _number(value: object):
    # JSON has a single number type. JS accepts 1.0 as the integer 1.
    if type(value) is float and value.is_integer():
        return int(value)
    return value


def _count(value: object, maximum: int = _MAX_COUNT) -> bool:
    # bool is an int subclass in Python, but a distinct JSON type.
    return type(value) is int and 0 <= value <= maximum


def clean_usage(value: object) -> dict | None:
    """Project runtime measurements onto the allowed counters only."""
    if type(value) is not dict or not all(type(k) is str for k in value):
        return None
    usage = {k: _number(value.get(k)) for k in ("input", "output")}
    if not _count(usage["input"]) or not _count(usage["output"]):
        return None
    for key, total in (("cached", "input"), ("reasoning", "output")):
        part = _number(value.get(key))
        if _count(part, usage[total]):
            usage[key] = part
    return usage


def _check(condition: bool) -> None:
    if not condition:
        raise ValueError()


def _record(value: object, required: str, optional: str = "") -> dict:
    # Snapshot plain containers. Never call methods on user-defined mappings.
    _check(type(value) is dict)
    keys = required.split()
    allowed = keys + optional.split()
    _check(len(value) <= len(allowed))
    row = value.copy()
    _check(all(type(k) is str and k in allowed for k in row))
    _check(all(k in row for k in keys))
    return {k: _number(v) for k, v in row.items()}


def _array(value: object, maximum: int) -> list:
    _check(type(value) is list and len(value) <= maximum)
    return value.copy()


def _identifier(value: object, size: int) -> bool:
    return (type(value) is str and len(value) == size and value != "0" * size
            and re.fullmatch("[a-f0-9]+", value) is not None)


def _status(value: object) -> bool:
    return type(value) is str and value in ("ok", "error", "canceled", "unknown")


def _span(value: object, duration: int, requests: set[str]) -> dict:
    row = _record(value, "id name kind status startMs durationMs",
                  "parentId provider model requestId usage repeated outputBytes")
    kind = row["kind"]
    _check(type(kind) is str and kind in ("model", "step", "tool"))
    _check(_identifier(row["id"], 16) and valid_name(row["name"]) and _status(row["status"]))
    _check(_count(row["startMs"], duration) and _count(row["durationMs"], duration - row["startMs"]))
    if "parentId" in row:
        _check(_identifier(row["parentId"], 16))
    if "repeated" in row:
        _check(kind == "tool" and type(row["repeated"]) is bool)
    if "outputBytes" in row:
        _check(kind == "tool" and _count(row["outputBytes"]))
    if kind != "model":
        _check(row.keys().isdisjoint(("model", "provider", "usage", "requestId")))
        return row
    _check(valid_key(row.get("provider")) and valid_name(row.get("model")))
    if "requestId" in row:
        key = row["requestId"]
        _check(type(key) is str and _REQUEST_ID.fullmatch(key) is not None and key not in requests)
        requests.add(key)
    if "usage" in row:
        raw = _record(row["usage"], "input output", "cached reasoning")
        usage = clean_usage(raw)
        # Stored records must already be clean. Never silently discard a field.
        _check(usage is not None and len(usage) == len(raw))
        row["usage"] = usage
    return row


def parse_run(value: object) -> dict:
    """Return an independent run, allowing children to appear before their parents."""
    try:
        run = _record(value, "version app environment traceId name status startedAt durationMs spans", "dropped")
        _check(type(run["version"]) is int and run["version"] == 1)
        _check(valid_key(run["app"]) and valid_key(run["environment"]) and valid_name(run["name"]))
        _check(_identifier(run["traceId"], 32) and _status(run["status"]))
        _check(_count(run["startedAt"], 2**53 - 1) and _count(run["durationMs"], 86_400_000))
        _check(_count(run.get("dropped", 0)))
        requests = set()
        parents = {}
        spans = _array(run["spans"], 256)
        for i, raw in enumerate(spans):
            span = _span(raw, run["durationMs"], requests)
            _check(span["id"] not in parents)
            parents[span["id"]] = span.get("parentId")
            spans[i] = span
        done = set()
        for current in parents:
            path = set()
            while current is not None and current not in done:
                _check(current in parents and current not in path)
                path.add(current)
                current = parents[current]
            done.update(path)
        run["spans"] = spans
        return run
    except ValueError:
        raise ValueError("Invalid SeikoTrace run") from None


def _fields(source: dict, sampled: dict) -> list:
    _check(valid_field_label(source["name"]))
    allowed = sampled.setdefault(source["name"], set())
    items = _array(source["fields"], 32)
    _check(len(items) > 0 and len(sampled) <= 32)
    seen = set()
    minimum = len(items) + 1  # braces and commas
    for i, item in enumerate(items):
        field = _record(item, "name bytes")
        name, size = field["name"], field["bytes"]
        _check(valid_field_label(name) and name not in seen)
        seen.add(name)
        allowed.add(name)
        _check(len(allowed) <= 32 and _count(size, 6 * _MAX_BYTES) and size > 0)
        # A JSON exponent may expand when the sampler re-serializes its value.
        minimum += len(name) + 3 + (size + 5) // 6
        items[i] = field
    _check(minimum <= source["bytes"])
    return items


def _sources(value: object, spans: dict) -> dict:
    sources = {}
    sampled = {}
    for item in _array(value, len(spans)):
        source = _record(item, "toolId name bytes " + " ".join(_TOTALS), "fields")
        key = source["toolId"]
        _check(type(key) is str and key in spans and key not in sources)
        tool = spans[key]
        _check(tool["kind"] == "tool" and tool["status"] == "ok")
        _check(type(source["name"]) is str and source["name"] == tool["name"])
        _check(_count(source["bytes"], _MAX_BYTES) and source["bytes"] == tool.get("outputBytes"))
        if "fields" in source:
            source["fields"] = _fields(source, sampled)
        sources[key] = source
    return sources


def _events(flow: dict, spans: dict, sources: dict) -> tuple[set[int], int]:
    totals = {key: dict.fromkeys(_TOTALS, 0) for key in sources}
    sent = set()
    errors = 0
    events = _array(flow["events"], 512)
    for i, item in enumerate(events):
        event = _record(item, "stage unknown toolIds", "modelId httpStatus requestIndex")
        stage = event["stage"]
        _check(type(stage) is str and stage in ("prepared", "sent") and _count(event["unknown"]))
        if stage == "prepared":
            key = event.get("modelId")
            _check("httpStatus" not in event and "requestIndex" not in event)
            _check(type(key) is str and key in spans and spans[key]["kind"] == "model")
        else:
            status, index = event.get("httpStatus"), event.get("requestIndex")
            _check("modelId" not in event and _count(status, 599) and status >= 100)
            _check(_count(index) and index > 0 and index not in sent)
            sent.add(index)
            if not 200 <= status < 300:
                errors += 1
        seen = set()
        size = 0
        event["toolIds"] = _array(event["toolIds"], 256)
        for key in event["toolIds"]:
            _check(type(key) is str and key in sources)
            size += sources[key]["bytes"]
            totals[key][stage + "Copies"] += 1
            totals[key][stage + "Bytes"] += sources[key]["bytes"]
            if key not in seen:
                totals[key][stage + "Requests"] += 1
                seen.add(key)
        _check(stage != "sent" or size <= 2 * _MAX_BYTES)
        events[i] = event
    for key, counts in totals.items():
        for name, count in counts.items():
            declared = sources[key][name]
            _check(type(declared) is int and declared == count)
    flow["events"] = events
    return sent, errors


def _flow(value: object, run: dict) -> dict:
    flow = _record(value, "version dropped sources events", "localHits transport")
    _check(type(flow["version"]) is int and flow["version"] == 1 and _count(flow["dropped"]))
    spans = {s["id"]: s for s in run["spans"]}
    models = [s for s in run["spans"] if s["kind"] == "model"]
    hits = flow.get("localHits", 0)
    possible = sum(s["status"] == "ok" and s.get("usage", {}).get("input") == 0
                   and s["usage"]["output"] == 0 for s in models)
    _check(_count(hits, possible))
    sources = _sources(flow["sources"], spans)
    flow["sources"] = list(sources.values())
    sent, errors = _events(flow, spans, sources)
    # Responses can arrive out of order, including in v1 records without transport.
    last = max(sent, default=0)
    _check(last <= len(sent) + flow["dropped"])
    if "transport" in flow:
        t = _record(flow["transport"], "attempts returned errors")
        attempts, returned = t["attempts"], t["returned"]
        _check(_count(attempts) and attempts > 0 and _count(returned, attempts))
        _check(_count(t["errors"], returned) and last <= attempts)
        _check(attempts - len(sent) <= flow["dropped"] and errors <= t["errors"])
        _check(len(sent) - errors <= returned - t["errors"])
        if not run.get("dropped"):
            _check(attempts == returned == len(models) - hits)
            _check(t["errors"] <= sum(s["status"] == "error" for s in models))
        flow["transport"] = t
    return flow


def parse_context_record(value: object) -> dict:
    """Validate a v1 run and the evidence linking its tools and model requests."""
    try:
        record = _record(value, "version run flow")
        _check(type(record["version"]) is int and record["version"] == 1)
        record["run"] = parse_run(record["run"])
        record["flow"] = _flow(record["flow"], record["run"])
        return record
    except ValueError:
        raise ValueError("Invalid SeikoTrace context record") from None
