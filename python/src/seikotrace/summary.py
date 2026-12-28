"""Validate aggregate results shared by workbench callbacks and storage adapters."""

import math

from .contract import valid_key, valid_name


_MAX_SAFE = 2**53 - 1
_COUNTS = {"from", "until", "runs", "ok", "error", "canceled", "unknown", "modelCalls",
           "metered", "input", "output", "cached", "cacheReports", "priced", "dropped"}


def valid_window(start_ms, end_ms):
    return (type(start_ms) is int and type(end_ms) is int
            and 0 <= start_ms < end_ms <= _MAX_SAFE)


def valid_summary_window(start_ms, end_ms, step_ms):
    return (valid_window(start_ms, end_ms) and type(step_ms) is int and 1 <= step_ms <= _MAX_SAFE
            and step_ms % 300_000 == 0 and (end_ms - 1) // step_ms - start_ms // step_ms < 1000)


def _object(value, keys):
    if type(value) is not dict:
        raise ValueError()
    row = value.copy()
    if not all(type(key) is str for key in row) or row.keys() != keys:
        raise ValueError()
    return row


def parse_summary(value, start_ms, end_ms, step_ms):
    """Detach and allowlist both SQL results and user-provided workbench summaries."""
    if not valid_summary_window(start_ms, end_ms, step_ms):
        raise ValueError()
    result = _object(value, {"scope", "buckets"})
    scope = _object(result["scope"], {"app", "environment", "name"})
    if not (valid_key(scope["app"]) and valid_key(scope["environment"]) and valid_name(scope["name"])):
        raise ValueError()
    rows = result["buckets"]
    if type(rows) is not list or len(rows) > 1000:
        raise ValueError()
    buckets = []
    previous = start_ms
    for raw in rows:
        row = _object(raw, _COUNTS | {"costUsd"})
        if not all(type(row[key]) is int and 0 <= row[key] <= _MAX_SAFE for key in _COUNTS):
            raise ValueError()
        first = row["from"]
        if (not previous <= first < end_ms or (first != start_ms and first % step_ms)
                or row["until"] != min(end_ms, (first // step_ms + 1) * step_ms)):
            raise ValueError()
        previous = row["until"]
        if (not row["runs"] or row["runs"] != sum(row[k] for k in ("ok", "error", "canceled", "unknown"))
                or not row["cacheReports"] <= row["metered"] <= row["modelCalls"]
                or row["cached"] > row["input"] or row["priced"] > row["metered"]):
            raise ValueError()
        cost = row["costUsd"]
        if row["priced"]:
            if type(cost) not in (int, float) or not math.isfinite(cost) or cost < 0:
                raise ValueError()
        elif cost is not None:
            raise ValueError()
        buckets.append(row)
    return {"scope": scope, "buckets": buckets}
