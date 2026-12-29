"""Verify explicit case pairs, independently of the unpaired cost diagnosis."""

from .analysis import _amount, _mix, _review_window, _tool_changes, analyze_context
from .cost import _rates
from .contract import parse_context_record, valid_key


def _index(rows, traces, requests):
    cases = {}
    for row in rows:
        if (type(row) is not dict or set(row) != {"caseId", "record"}
                or not valid_key(row["caseId"]) or row["caseId"] in cases):
            raise ValueError("Expected a unique caseId and record")
        if len(cases) >= 500:
            raise ValueError("At most 500 case pairs")
        item = parse_context_record(row["record"])
        run = item["run"]
        if run["traceId"] in traces:
            raise ValueError("Duplicate run")
        traces.add(run["traceId"])
        for span in run["spans"]:
            if "requestId" in span:
                if span["requestId"] in requests:
                    raise ValueError("Duplicate model request")
                requests.add(span["requestId"])
        cases[row["caseId"]] = item
    return cases


def _summary(context, all_calls):
    m = context["metrics"]
    measured = (all_calls and m["modelCalls"] == m["metered"] and
                not m["dropped"] and not context["localHits"])
    priced = measured and m["coverage"] == "full"
    complete = context["completeRuns"] == context["runs"]
    return dict(runs=m["runs"], ok=m["ok"], modelCalls=m["modelCalls"],
                input=m["input"] if measured else None, costUsd=m["costUsd"] if priced else None,
                perSuccessUsd=m["perSuccessUsd"] if priced else None,
                reviewBytes=context["reviewBytes"] if complete else None,
                sentBytes=context["sentBytes"] if complete else None)


def _delta(a, b, key):
    return None if a[key] is None or b[key] is None else b[key] - a[key]


def verify_optimization(before, after, rates=(), goal="cost"):
    """Check one to 500 independently assigned business cases, after minus before."""
    return _verify(before, after, rates, goal)[0]


def _verify(before, after, rates, goal):
    """Retain exact costs for policy decisions, outside the public verification report."""
    if goal not in ("cost", "context"):
        raise ValueError("Invalid optimization goal")
    table = _rates(rates)
    rates = [row.copy() for row in rates]
    traces, requests = set(), set()
    left, right = _index(before, traces, requests), _index(after, traces, requests)
    if not left or left.keys() != right.keys():
        raise ValueError("Expected non-empty matching caseIds")
    a, b = _review_window(left.values(), rates), _review_window(right.values(), rates)
    if a["scope"] != b["scope"]:
        raise ValueError("Expected one application, environment and operation")
    changed = _mix(a["metrics"]) != _mix(b["metrics"])
    cases, amounts = [], {}
    calls_a = calls_b = True
    for key in sorted(left):
        old, new = left[key], right[key]
        x, y = analyze_context([old], rates), analyze_context([new], rates)
        changed |= _mix(x["metrics"]) != _mix(y["metrics"])
        ac, bc = x["metrics"]["modelCalls"] > 0, y["metrics"]["modelCalls"] > 0
        calls_a &= ac
        calls_b &= bc
        first, second = _summary(x, ac), _summary(y, bc)
        cost = None
        if first["costUsd"] is not None and second["costUsd"] is not None:
            old_cost, new_cost = _amount(x["metrics"], table), _amount(y["metrics"], table)
            amounts[key] = (old_cost, new_cost)
            cost = (new_cost - old_cost) / 10**12
        cases.append(dict(caseId=key, before=old["run"]["status"], after=new["run"]["status"],
                          inputDelta=_delta(first, second, "input"), costDeltaUsd=cost))

    first, second = _summary(a, calls_a), _summary(b, calls_b)
    delta = unit = totals = None
    if first["costUsd"] is not None and second["costUsd"] is not None:
        old_amount, new_amount = _amount(a["metrics"], table), _amount(b["metrics"], table)
        totals = (old_amount, new_amount)
        delta = (new_amount - old_amount) / 10**12
        if first["perSuccessUsd"] is not None and second["perSuccessUsd"] is not None:
            n, m = first["ok"], second["ok"]
            unit = (new_amount * n - old_amount * m) / 10**12 / (n * m)
    review, sent = _delta(first, second, "reviewBytes"), _delta(first, second, "sentBytes")
    regressed = any(c["before"] == "ok" and c["after"] in ("error", "canceled") for c in cases)
    reasons = dict(incomplete_cost=not calls_a or not calls_b or any(
        s["metrics"]["coverage"] != "full" for s in (a, b)),
        unknown_outcome=a["unknown"] or b["unknown"], no_success=not a["ok"] or not b["ok"],
        regression=regressed, model_mix_changed=changed, local_cache=a["localHits"] or b["localHits"],
        canceled=a["canceled"] or b["canceled"], incomplete_context=goal == "context" and review is None)
    blockers = [name for name, blocked in reasons.items() if blocked]
    if regressed:
        verdict = "regression"
    elif blockers:
        verdict = "inconclusive"
    elif delta < 0 and unit < 0 and (goal == "cost" or (review < 0 and sent < 0)):
        verdict = "observed"
    else:
        verdict = "not_observed"
    report = dict(goal=goal, verdict=verdict, before=first, after=second, cases=cases, blockers=blockers,
                  deltaUsd=delta, perSuccessDeltaUsd=unit, reviewDeltaBytes=review, sentDeltaBytes=sent,
                  change=delta / first["costUsd"] if delta is not None and first["costUsd"] else None,
                  tools=_tool_changes(a, b) if review is not None else [])
    return report, totals, amounts
