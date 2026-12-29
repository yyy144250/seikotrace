"""Evaluate a CI budget against independently paired business cases."""

from ._configuration import _case_label, _version_one
from .contract import _array, _check, _count, _record
from .verification import _verify


def _policy(value):
    data = _version_one(value, "minPairs maxCostBps", "maxCaseCostBps maxInputBps maxReviewBps caseIds")
    _check(_count(data["minPairs"], 500) and data["minPairs"] > 0)
    for name in ("maxCostBps", "maxCaseCostBps", "maxInputBps", "maxReviewBps"):
        if name in data:
            _check(_count(data[name], 1_000_000))
    if "caseIds" in data:
        labels = _array(data["caseIds"], 500)
        _check(labels and all(_case_label(label) for label in labels) and len(set(labels)) == len(labels))
        data["caseIds"] = labels
    return data


def _cases(rows):
    pairs = _array(rows, 500)
    for index, raw in enumerate(pairs):
        row = _record(raw, "caseId record")
        _check(_case_label(row["caseId"]))
        pairs[index] = row
    return pairs


def _exceeds(before, after, limit):
    return after * 10_000 > before * (10_000 + limit)


def _limits(policy, report, totals, amounts):
    a, b = report["before"], report["after"]
    left, right = totals
    violations = []
    if _exceeds(left, right, policy["maxCostBps"]):
        violations.append(dict(rule="total_cost"))
    # Cross-multiply success counts to avoid rounding either per-success price.
    if _exceeds(left * b["ok"], right * a["ok"], policy["maxCostBps"]):
        violations.append(dict(rule="success_cost"))
    if "maxInputBps" in policy and _exceeds(a["input"], b["input"], policy["maxInputBps"]):
        violations.append(dict(rule="input"))
    if "maxReviewBps" in policy and _exceeds(a["reviewBytes"], b["reviewBytes"], policy["maxReviewBps"]):
        violations.append(dict(rule="review"))
    if "maxCaseCostBps" in policy:
        for label, costs in sorted(amounts.items()):
            if _exceeds(*costs, policy["maxCaseCostBps"]):
                violations.append(dict(rule="case_cost", caseId=label))
    return violations


def check_regression(before, after, rates, policy):
    """Run paired verification and enforce exact basis-point limits on comparable evidence."""
    try:
        policy = _policy(policy)
        goal = "context" if "maxReviewBps" in policy else "cost"
        _check(type(rates) in (list, tuple))
        prices = [_record(row, "provider model input cached output") for row in rates]
        report, totals, amounts = _verify(_cases(before), _cases(after), prices, goal)
    except (ValueError, RecursionError):
        raise ValueError("Invalid regression policy, rates or case pairs") from None

    cases = report["cases"]
    blockers = [reason for reason in report["blockers"] if reason != "regression"]
    if len(cases) < policy["minPairs"]:
        blockers.append("min_pairs")
    if "caseIds" in policy and set(policy["caseIds"]) != {c["caseId"] for c in cases}:
        blockers.append("case_set")
    violations = [dict(rule="business", caseId=c["caseId"]) for c in cases
                  if c["before"] == "ok" and c["after"] in ("error", "canceled")]
    if not violations and not blockers:
        violations = _limits(policy, report, totals, amounts)
    status = "fail" if violations else "inconclusive" if blockers else "pass"
    return dict(version=1, status=status, policy=policy, verification=report,
                blockers=blockers, violations=violations)
