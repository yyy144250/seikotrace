"""Run-level cost metrics matching the public SeikoTrace v1 summarize API."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable

from .contract import parse_run, valid_key, valid_name


_MILLION = 10**6
_MAX_SAFE = 2**53 - 1
_COUNTERS = (
    "modelCalls", "modelErrors", "metered", "priced", "missingRate", "missingCache",
    "input", "output", "cached", "reasoning", "cacheReports", "reasoningReports",
)


def _units(value: object) -> int:
    """Convert USD per million tokens to integer trillionths of a dollar per token."""
    if (type(value) is int or type(value) is float) and 0 <= value <= _MILLION:
        units = round(value * _MILLION)
        if units / _MILLION == value:
            return units
    raise ValueError("Expected USD per million in [0, 1000000] with at most six decimal places")


def _rates(rates) -> dict:
    if type(rates) is not list and type(rates) is not tuple:
        raise ValueError("Expected a list or tuple of rates")
    table = {}
    for row in rates:
        if (type(row) is not dict or not all(type(k) is str for k in row)
                or not valid_key(row.get("provider")) or not valid_name(row.get("model"))):
            raise ValueError("Invalid rate identity")
        key = row["provider"], row["model"]
        if key in table:
            raise ValueError("Duplicate provider and model in rates")
        table[key] = {k: _units(row.get(k)) for k in ("input", "cached", "output")}
    return table


def _price(usage: dict, rate: dict) -> int | None:
    if usage["input"] and "cached" not in usage and rate["input"] != rate["cached"]:
        return None
    # Cached and reasoning tokens already belong to input and output respectively.
    cached = usage.get("cached", 0)
    return ((usage["input"] - cached) * rate["input"]
            + cached * rate["cached"] + usage["output"] * rate["output"])


def _add(left: int, right: int) -> int:
    total = left + right
    if total > _MAX_SAFE:
        raise ValueError("Invalid or overflowing trace counter")
    return total


class _Totals:
    def __init__(self):
        self.counts = dict.fromkeys(_COUNTERS, 0)
        self.amount = 0

    def add(self, span: dict, rate: dict | None, amount: int | None) -> None:
        counts = self.counts
        counts["modelCalls"] += 1
        counts["modelErrors"] += int(span["status"] == "error")
        usage = span.get("usage")
        if usage is None:
            return
        counts["metered"] += 1
        for key, value in usage.items():
            counts[key] = _add(counts[key], value)
        counts["cacheReports"] += int("cached" in usage)
        counts["reasoningReports"] += int("reasoning" in usage)
        if rate is None:
            counts["missingRate"] += 1
        elif amount is None:
            counts["missingCache"] += 1
        else:
            counts["priced"] += 1
            self.amount += amount

    def report(self, dropped: int) -> dict:
        priced = self.counts["priced"]
        if not priced:
            return {**self.counts, "costUsd": None, "coverage": "unknown"}
        partial = dropped > 0 or priced != self.counts["modelCalls"]
        return {**self.counts, "costUsd": self.amount / 10**12,
                "coverage": "partial" if partial else "full"}


def _groups(groups: dict, labels: tuple[str, str], dropped: int) -> list:
    rows = [{**dict(zip(labels, key)), **group.report(dropped)} for key, group in groups.items()]
    # Stable ties keep first-seen order. A known zero cost precedes unknown costs.
    return sorted(rows, key=lambda row: row["costUsd"] if row["costUsd"] is not None else -1,
                  reverse=True)


def _checked_runs(runs: Iterable[dict]) -> Iterable[dict]:
    if not isinstance(runs, Iterable) or isinstance(runs, (dict, str, bytes)):
        raise ValueError("Expected an iterable of runs")
    scope = None
    traces, requests = set(), set()
    for raw in runs:
        run = parse_run(raw)
        identity = run["app"], run["environment"]
        if scope is not None and identity != scope:
            raise ValueError("Use separate reports for different applications or environments")
        scope = identity
        if run["traceId"] in traces:
            raise ValueError("Duplicate run")
        traces.add(run["traceId"])
        for span in run["spans"]:
            if "requestId" in span:
                if span["requestId"] in requests:
                    raise ValueError("Duplicate model request")
                requests.add(span["requestId"])
        yield run


def summarize(runs: Iterable[dict], rates=()) -> dict:
    """Price validated runs from one app and environment, rejecting replayed requests.

    Rates are USD per million tokens. A partial cost covers priced calls only.
    Only complete pricing and known outcomes permit a cost per business success.
    """
    table = _rates(rates)
    total = _Totals()
    models, stages = defaultdict(_Totals), defaultdict(_Totals)
    outcomes = dict.fromkeys(("ok", "error", "canceled", "unknown"), 0)
    tools = dropped = duration = 0
    for run in _checked_runs(runs):
        outcomes[run["status"]] += 1
        dropped = _add(dropped, run.get("dropped", 0))
        duration = _add(duration, run["durationMs"])
        spans = {span["id"]: span for span in run["spans"]}
        for span in run["spans"]:
            if span["kind"] == "tool":
                tools += 1
            if span["kind"] != "model":
                continue
            key = span["provider"], span["model"]
            rate = table.get(key)
            amount = _price(span["usage"], rate) if rate is not None and "usage" in span else None
            # Attribute each model call once, to its immediate parent or to itself.
            parent = spans.get(span.get("parentId"), span)
            stage = parent["kind"], parent["name"]
            for group in (total, models[key], stages[stage]):
                group.add(span, rate, amount)

    result = total.report(dropped)
    per_success = None
    if outcomes["ok"] and not outcomes["unknown"] and result["coverage"] == "full":
        per_success = result["costUsd"] / outcomes["ok"]
    return {
        **result, **outcomes, "runs": sum(outcomes.values()), "toolCalls": tools,
        "dropped": dropped, "durationMs": duration, "perSuccessUsd": per_success,
        "models": _groups(models, ("provider", "model"), dropped),
        "stages": _groups(stages, ("kind", "name"), dropped),
    }
