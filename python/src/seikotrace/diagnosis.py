"""Attribute cost changes between two unpaired samples of one operation."""

from __future__ import annotations

from collections import Counter
from collections.abc import Iterable

from .analysis import analyze_context
from .contract import parse_context_record
from .cost import _price, _rates


_METRICS = ("runs", "ok", "modelCalls", "modelErrors", "metered", "priced", "missingRate",
            "missingCache", "dropped", "input", "cached", "cacheReports", "output", "costUsd")
_REVIEW_BYTES = 4096


class _Sample:
    def __init__(self, records, rates, table, traces, requests):
        if not isinstance(records, Iterable) or isinstance(records, (dict, str, bytes)):
            raise ValueError("Expected an iterable of context records")
        self.missing_calls = self.model_error = False
        self.models, self.stages, self.tokens = Counter(), Counter(), Counter()
        self.peak_bytes = Counter()

        def checked():
            for raw in records:
                record = parse_context_record(raw)
                run = record["run"]
                if run["traceId"] in traces:
                    raise ValueError("Duplicate run")
                traces.add(run["traceId"])
                self._observe(run, record["flow"], table, requests)
                yield record

        self.context = analyze_context(checked(), rates)
        self.metrics = m = self.context["metrics"]
        self.runs = m["runs"]
        self.gaps = {
            "calls": not self.runs or self.missing_calls,
            "dropped": m["dropped"] > 0,
            "metering": m["metered"] < m["modelCalls"],
            "pricing": m["missingRate"] > 0,
            "missing_cache": m["missingCache"] > 0,
            "local_cache": self.context["localHits"] > 0,
        }
        self.summary = {key: m[key] for key in _METRICS}
        self.summary.update(completeRuns=self.context["completeRuns"], reviewBytes=self.context["reviewBytes"],
                            perRunUsd=None if any(self.gaps.values()) else m["costUsd"] / self.runs)
        self.total = sum(self.models.values())

    def _observe(self, run, flow, table, requests):
        # Keep exact trillionths for differences. Rounded USD subtotals can lose small changes.
        spans = {s["id"]: s for s in run["spans"]}
        models = [s for s in spans.values() if s["kind"] == "model"]
        self.missing_calls |= not models
        for model in models:
            self.model_error |= model["status"] != "ok"
            if "requestId" in model:
                if model["requestId"] in requests:
                    raise ValueError("Duplicate model request")
                requests.add(model["requestId"])
            key = model["provider"], model["model"]
            rate, usage = table.get(key), model.get("usage")
            if rate is None or usage is None:
                continue
            amount = _price(usage, rate)
            if amount is None:
                continue
            parent = spans.get(model.get("parentId"), model)
            self.models[key] += amount
            self.stages[parent["kind"], parent["name"]] += amount
            output = usage["output"] * rate["output"]
            cached = usage.get("cached", 0) * rate["cached"]
            self.tokens["uncached"] += amount - output - cached
            self.tokens["cached"] += cached
            self.tokens["output"] += output
            self.tokens["input"] += amount - output

        # Only used when all runs have complete transport evidence.
        review = Counter()
        for source in flow["sources"]:
            review[source["name"]] += max(0, source["sentCopies"] - 1) * source["bytes"]
        for name, size in review.items():
            self.peak_bytes[name] = max(self.peak_bytes[name], size)


def _mix_changed(a, b):
    if not a["modelCalls"] or not b["modelCalls"]:
        return False

    def weights(metrics, denominator):
        return {(row["provider"], row["model"]): row["modelCalls"] * denominator
                for row in metrics["models"]}

    return weights(a, b["modelCalls"]) != weights(b, a["modelCalls"])


def _issues(a, b):
    issues = ["sample"] if min(a.runs, b.runs) < 10 else []
    issues.extend(key for key in a.gaps if a.gaps[key] or b.gaps[key])
    blocked = bool(issues)
    if any(s.metrics["ok"] != s.runs for s in (a, b)):
        issues.append("outcome")
    if a.model_error or b.model_error:
        issues.append("model_error")
    if _mix_changed(a.metrics, b.metrics):
        issues.append("model_mix")
    if any(s.metrics["cacheReports"] != s.metrics["modelCalls"] for s in (a, b)):
        issues.append("cache_unknown")
    if any(s.context["completeRuns"] != s.runs for s in (a, b)):
        issues.append("context")
    return issues, blocked


def _row(old, new, n, m):
    return dict(beforeUsd=old / 10**12 / n, afterUsd=new / 10**12 / m,
                deltaUsd=(new * n - old * m) / 10**12 / (n * m))


def _groups(old, new, n, m, keys):
    rows = [{**dict(zip(keys, key)), **_row(old[key], new[key], n, m)}
            for key in old.keys() | new.keys()]
    # Match JavaScript's UTF-16 string order even for supplementary characters.
    return sorted(rows, key=lambda r: (-abs(r["deltaUsd"]), *(r[k].encode("utf-16-be") for k in keys)))


def _advice(a, b):
    old, new = a.metrics, b.metrics

    def increased(key):
        return new[key] * a.runs > old[key] * b.runs

    def dearer(key):
        return b.tokens[key] * a.runs > a.tokens[key] * b.runs

    advice = []
    if increased("modelCalls"):
        advice.append("calls")
    if increased("input") and dearer("input"):
        advice.append("input")
    if new["cached"] * old["input"] < old["cached"] * new["input"]:
        advice.append("cache")
    if increased("output") and dearer("output"):
        advice.append("output")
    return advice


def _tools(a, b):
    old = {t["name"]: t["reviewBytes"] / a.runs for t in a.context["tools"]}
    rows = []
    for tool in b.context["tools"]:
        name, total, affected = tool["name"], tool["reviewBytes"], tool["affectedRuns"]
        before, after = old.get(name, 0), total / b.runs
        # Same recurring pattern as the TypeScript context analyzer.
        if (after <= before or total < _REVIEW_BYTES or affected < 3
                or 2 * affected < tool["eligibleRuns"] or 2 * b.peak_bytes[name] > total):
            continue
        field = next(({k: f[k] for k in ("name", "reviewCompactBytes", "eligibleRuns")}
                      for f in tool["fields"] if f["eligibleRuns"] >= 3
                      and f["reviewCompactBytes"] >= _REVIEW_BYTES), None)
        action = "duplicate" if 2 * tool["reviewDuplicateBytes"] >= total else "carry"
        rows.append(dict(name=name, beforeBytes=before, afterBytes=after, deltaBytes=after - before,
                         affectedRuns=affected, action=action, field=field))
    return sorted(rows, key=lambda r: (-r["deltaBytes"], r["name"].encode("utf-16-be")))


def diagnose_cost(before: Iterable[dict], after: Iterable[dict], rates=()) -> dict:
    """Compare unpaired context samples using the same prices throughout.

    Each breakdown independently explains the per-run change. Review bytes
    identify leads for a paired experiment and never enter the USD amounts.
    """
    table, traces, requests = _rates(rates), set(), set()
    # An input generator may mutate the caller's rate list while it yields runs.
    rates = [row.copy() for row in rates]
    a = _Sample(before, rates, table, traces, requests)
    b = _Sample(after, rates, table, traces, requests)
    if a.runs and b.runs and a.context["scope"] != b.context["scope"]:
        raise ValueError("Expected one application, environment and operation")
    issues, blocked = _issues(a, b)
    result = dict(before=a.summary, after=b.summary, issues=issues, deltaUsd=None, volumeUsd=None,
                  unitUsd=None, perRunDeltaUsd=None, models=[], stages=[], tokens=[], advice=[], tools=[])
    if blocked:
        return result

    n, m = a.runs, b.runs
    change = b.total * n - a.total * m
    kinds = ("input", "output") if "cache_unknown" in issues else ("uncached", "cached", "output")
    result.update(deltaUsd=(b.total - a.total) / 10**12,
                  volumeUsd=a.total * (m - n) / 10**12 / n,
                  unitUsd=change / 10**12 / n, perRunDeltaUsd=change / 10**12 / (n * m),
                  models=_groups(a.models, b.models, n, m, ("provider", "model")),
                  stages=_groups(a.stages, b.stages, n, m, ("kind", "name")),
                  tokens=[dict(kind=k, **_row(a.tokens[k], b.tokens[k], n, m)) for k in kinds])
    if not issues and change > 0:
        result["advice"] = _advice(a, b)
        if "input" in result["advice"]:
            result["tools"] = _tools(a, b)
    return result
