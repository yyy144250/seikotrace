"""Offline evidence for reviewing repeated tool results and comparing one case."""

from __future__ import annotations

from collections.abc import Iterable

from .contract import parse_context_record
from .cost import _price, _rates, summarize


def _tool(name: str) -> dict:
    return dict(name=name, runs=0, calls=0, repeatedCalls=0, outputs=0, preparedBytes=0,
                sentCopies=0, sentBytes=0, firstSeenBytes=0, carriedBytes=0, duplicateBytes=0,
                reviewBytes=0, reviewDuplicateBytes=0, affectedRuns=0, eligibleRuns=0, fields={})


def _observe(result: dict, tools: dict, run: dict, flow: dict) -> None:
    sent = [e for e in flow["events"] if e["stage"] == "sent"]
    unknown = sum(e["unknown"] for e in sent)
    models = [s for s in run["spans"] if s["kind"] == "model"]
    hits = flow.get("localHits", 0)
    # Cache hits can bypass the transport. Exclude the entire run from review.
    complete = (bool(sent) and not (unknown or hits or flow["dropped"] or run.get("dropped"))
                and all(s["status"] == "ok" for s in models)
                and len(sent) == len(models)
                and flow.get("transport") == dict(attempts=len(sent), returned=len(sent), errors=0))
    result["completeRuns" if complete else "partialRuns" if sent else "unobservedRuns"] += 1
    result["matchedRequests"] += len(sent)
    result["unknownMessages"] += unknown
    result["localHits"] += hits

    names, affected, sampled = set(), set(), set()
    for span in run["spans"]:
        if span["kind"] != "tool":
            continue
        name = span["name"]
        if name not in tools:
            tools[name] = _tool(name)
        row = tools[name]
        row["calls"] += 1
        row["repeatedCalls"] += int(span.get("repeated", False))
        if name not in names:
            names.add(name)
            row["runs"] += 1
            row["eligibleRuns"] += int(complete)

    # Per-source counts survive concurrent HTTP requests completing out of order.
    # Each request after the first carries one copy. Extra copies are duplicates.
    for src in flow["sources"]:
        name, size = src["name"], src["bytes"]
        row = tools[name]
        copies, requests = src["sentCopies"], src["sentRequests"]
        carry = max(0, requests - 1) * size
        duplicates = (copies - requests) * size
        row["outputs"] += 1
        row["preparedBytes"] += src["preparedBytes"]
        row["sentCopies"] += copies
        row["sentBytes"] += src["sentBytes"]
        row["firstSeenBytes"] += size if copies else 0
        row["carriedBytes"] += carry
        row["duplicateBytes"] += duplicates
        if complete and carry + duplicates:
            row["reviewBytes"] += carry + duplicates
            row["reviewDuplicateBytes"] += duplicates
            if name not in affected:
                affected.add(name)
                row["affectedRuns"] += 1

        # Compact JSON field sizes are independent of the original UTF-8 sizes.
        for field in src.get("fields", ()):
            key, length = field["name"], field["bytes"]
            item = row["fields"].setdefault(key, dict(name=key, runs=0, eligibleRuns=0, outputs=0,
                compactBytes=0, sentCompactBytes=0, reviewCompactBytes=0))
            if (name, key) not in sampled:
                sampled.add((name, key))
                item["runs"] += 1
                item["eligibleRuns"] += int(complete)
            item["outputs"] += 1
            item["compactBytes"] += length
            item["sentCompactBytes"] += length * copies
            if complete:
                item["reviewCompactBytes"] += length * max(copies - 1, 0)


def _recommend(tool: dict) -> str:
    if not tool["eligibleRuns"]:
        return "先核对出站记录、缓存命中和失败请求。"
    if tool["reviewDuplicateBytes"] and 2 * tool["reviewDuplicateBytes"] >= tool["reviewBytes"]:
        return "检查同一次请求是否重复拼接了工具结果。"
    if tool["reviewBytes"]:
        return "检查后续请求是否仍需完整明细，用同一案例验证精简后业务结果。"
    if tool["repeatedCalls"]:
        return "先检查同参调用是否由重试引起。"
    return "在完整观测的运行中未发现重复发送。"


def analyze_context(records: Iterable[dict], rates=()) -> dict:
    """Analyze one application, environment and operation without joining content.

    Raw bytes include partial observations. Only fully observed, successful
    model requests without local cache hits contribute to reviewBytes.
    """
    if not isinstance(records, Iterable) or isinstance(records, (dict, str, bytes)):
        raise ValueError("Expected an iterable of context records")
    result = dict(version=1, scope=None, completeRuns=0, partialRuns=0, unobservedRuns=0,
                  matchedRequests=0, unknownMessages=0, localHits=0)
    tools = {}

    def runs():
        for raw in records:
            record = parse_context_record(raw)
            run = record["run"]
            scope = dict(app=run["app"], environment=run["environment"], operation=run["name"])
            if result["scope"] is not None and scope != result["scope"]:
                raise ValueError("Expected one application, environment and operation")
            result["scope"] = scope
            _observe(result, tools, run, record["flow"])
            yield run

    # summarize also checks for duplicate trace IDs and model request IDs.
    metrics = summarize(runs(), rates)
    result["metrics"] = metrics
    for key in ("runs", "ok", "error", "canceled", "unknown"):
        result[key] = metrics[key]
    for key in ("sentBytes", "firstSeenBytes", "carriedBytes", "duplicateBytes", "reviewBytes"):
        result[key] = sum(t[key] for t in tools.values())
    for tool in tools.values():
        tool["fields"] = sorted(tool["fields"].values(), key=lambda f: (
            -f["reviewCompactBytes"], -f["sentCompactBytes"], f["name"]))
        tool["recommendation"] = _recommend(tool)
    result["tools"] = sorted(tools.values(), key=lambda t: (-t["reviewBytes"], -t["sentBytes"], t["name"]))
    return result


# Use the browser engine's per-side limits for the new two-window APIs. Keep
# the existing public streaming analyze_context API and its callers unchanged.
_MAX_WINDOW_RUNS = 100_000


def _review_window(validated, rates):
    def bounded():
        requests = 0
        tools, fields = set(), set()
        for i, record in enumerate(validated):
            if i >= _MAX_WINDOW_RUNS:
                raise ValueError("Context window too large")
            for span in record["run"]["spans"]:
                requests += int("requestId" in span)
                if span["kind"] == "tool":
                    tools.add(span["name"])
            for source in record["flow"]["sources"]:
                fields.update((source["name"], f["name"]) for f in source.get("fields", ()))
            if requests > 1_000_000 or len(tools) > 4096 or len(fields) > 16_384:
                raise ValueError("Context window too large")
            yield record

    result = analyze_context(bounded(), rates)
    limit = 2**53 - 1
    if (sum(t["eligibleRuns"] for t in result["tools"]) > 1_000_000
            or result["sentBytes"] > limit or result["unknownMessages"] > limit):
        raise ValueError("Context window too large")
    for tool in result["tools"]:
        if tool["preparedBytes"] > limit or any(
            f[key] > limit for f in tool["fields"]
            for key in ("compactBytes", "sentCompactBytes", "reviewCompactBytes")
        ):
            raise ValueError("Context window too large")
    return result


def _mix(metrics: dict) -> dict:
    return {(m["provider"], m["model"]): m["modelCalls"] / metrics["modelCalls"]
            for m in metrics["models"]}


def _tool_changes(before: dict, after: dict) -> list:
    changes = {}
    for side, sign in ((before, -1), (after, 1)):
        for tool in side["tools"]:
            name = tool["name"]
            row = changes.setdefault(name, dict(name=name, sentDeltaBytes=0, reviewDeltaBytes=0))
            row["sentDeltaBytes"] += sign * tool["sentBytes"]
            row["reviewDeltaBytes"] += sign * tool["reviewBytes"]
    return sorted(changes.values(), key=lambda row: (row["reviewDeltaBytes"], row["name"].encode("utf-16-be")))


def _amount(metrics, table):
    """Reprice fully covered model totals in trillionths without rescanning spans."""
    return sum(_price(m, table[m["provider"], m["model"]]) for m in metrics["models"])


def compare_context(before: dict, after: dict, rates=()) -> dict:
    """Compare independent runs of the same caller-selected case, after minus before.

    Byte deltas, reported input tokens and priced costs are separate observations.
    A regression takes precedence over any traffic or cost reduction.
    """
    first, second = parse_context_record(before), parse_context_record(after)
    old, new = first["run"], second["run"]
    if old["traceId"] == new["traceId"]:
        raise ValueError("Duplicate run")
    requests = {s["requestId"] for s in old["spans"] if "requestId" in s}
    if any(s.get("requestId") in requests for s in new["spans"]):
        raise ValueError("Duplicate model request")

    left, right = analyze_context([first], rates), analyze_context([second], rates)
    if left["scope"] != right["scope"]:
        raise ValueError("Expected one application, environment and operation")
    a, b = left["metrics"], right["metrics"]
    complete = left["completeRuns"] == right["completeRuns"] == 1
    local = bool(left["localHits"] or right["localHits"])
    measured = not local and all(m["modelCalls"] == m["metered"] > 0 and not m["dropped"] for m in (a, b))
    priced = not local and a["coverage"] == b["coverage"] == "full"
    regression = bool(a["ok"] and (b["error"] or b["canceled"]))
    blockers = []
    if regression:
        blockers.append("regression")
    if a["unknown"] or b["unknown"]:
        blockers.append("unknown_outcome")
    if not a["ok"] or not b["ok"]:
        blockers.append("no_success")
    if local:
        blockers.append("local_cache")
    if not complete:
        blockers.append("incomplete_context")
    if a["coverage"] != "full" or b["coverage"] != "full":
        blockers.append("incomplete_cost")
    if _mix(a) != _mix(b):
        blockers.append("model_mix_changed")

    sent = right["sentBytes"] - left["sentBytes"] if complete else None
    review = right["reviewBytes"] - left["reviewBytes"] if complete else None
    table = _rates(rates)
    cost = (_amount(b, table) - _amount(a, table)) / 10**12 if priced else None
    per_success = cost if a["ok"] and b["ok"] else None
    if regression:
        verdict = "regression"
    elif blockers:
        verdict = "inconclusive"
    elif review < 0 and sent < 0 and cost < 0:
        verdict = "observed"
    else:
        verdict = "not_observed"
    return dict(before=left, after=right, verdict=verdict, blockers=blockers,
                contextComplete=complete, reviewDeltaBytes=review, sentDeltaBytes=sent,
                inputDelta=b["input"] - a["input"] if measured else None,
                costDeltaUsd=cost, perSuccessDeltaUsd=per_success,
                tools=_tool_changes(left, right) if complete else [])
