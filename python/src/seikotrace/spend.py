"""Compare spend in adjacent equal periods of a single priced summary."""

import math
from sys import float_info

from .summary import parse_summary

_METRICS = ("runs", "ok", "modelCalls", "metered", "priced", "dropped",
            "input", "output", "cached", "cacheReports")


def _interval(rows, start, end):
    totals = {key: sum(row[key] for row in rows) for key in _METRICS}
    if any(count >= 2**53 for count in totals.values()):
        raise ValueError("Spend counter overflow")
    cost = 0.0
    for row in rows:
        cost += row["costUsd"] or 0
    if not math.isfinite(cost):
        raise ValueError("Spend amount overflow")
    complete = 0 < totals["priced"] == totals["modelCalls"] and not totals["dropped"]
    return {**totals, "from": start, "until": end,
            "costUsd": cost if totals["priced"] else None,
            "perRunUsd": cost / totals["runs"] if complete else None}


def _signal(a, b):
    # Compare rates exactly at the 20% boundary, including fractional baselines.
    for metric, denominator, signal in (("modelCalls", "runs", "calls"),
                                        ("input", "modelCalls", "input"),
                                        ("output", "modelCalls", "output")):
        if a[metric] and 5 * b[metric] * a[denominator] >= 6 * a[metric] * b[denominator]:
            return signal
    if (a["cacheReports"] == a["modelCalls"] and b["cacheReports"] == b["modelCalls"]
            and a["input"] and b["input"]
            and 10 * (a["cached"] * b["input"] - b["cached"] * a["input"]) >= a["input"] * b["input"]):
        return "cache"
    return None


def analyze_spend(value: object, *, start_ms: int, end_ms: int, step_ms: int) -> dict:
    """Analyze one PostgreSQL summary using the same bounds and prices throughout.

    Exclude clipped edges and the oldest full bucket on an odd grid. Empty slots
    still count as elapsed time. Signals are leads for investigation, not causes.
    """
    try:
        rows = parse_summary(value, start_ms, end_ms, step_ms)["buckets"]
    except (ValueError, OverflowError):
        raise ValueError("Invalid SeikoTrace summary") from None
    result = dict(status="insufficient", reason="window", before=None, after=None,
                  deltaUsd=None, change=None, volumeUsd=None, unitUsd=None,
                  driver=None, signal=None, evidenceFrom=None)
    end = end_ms - end_ms % step_ms
    length = (end - start_ms) // (2 * step_ms) * step_ms
    if length <= 0:
        return result

    split = end - length
    rows = [row for row in rows if split - length <= row["from"] and row["until"] <= end]
    current = [row for row in rows if row["from"] >= split]
    a = result["before"] = _interval([r for r in rows if r["from"] < split], split - length, split)
    b = result["after"] = _interval(current, split, end)
    for reason, missing in (("dropped", lambda r: r["dropped"] > 0),
                            ("metering", lambda r: r["metered"] < r["modelCalls"]),
                            ("pricing", lambda r: r["priced"] < r["modelCalls"])):
        gap = next(filter(missing, rows), None)
        if gap:
            return {**result, "status": "partial", "reason": reason, "evidenceFrom": gap["from"]}
    if min(a["runs"], b["runs"]) < 10:
        return {**result, "reason": "sample"}
    if a["perRunUsd"] is None or b["perRunUsd"] is None:
        return {**result, "reason": "calls"}

    delta = b["costUsd"] - a["costUsd"]
    volume = (b["runs"] - a["runs"]) * a["perRunUsd"]
    unit = delta - volume
    change = delta / a["costUsd"] if a["costUsd"] else None
    if not all(math.isfinite(n) for n in (volume, unit, change or 0)):
        raise ValueError("Spend change overflow")
    peak = max(current, key=lambda r: (r["costUsd"] if r["costUsd"] is not None else -1, r["from"]))
    result.update(status="stable", reason=None, deltaUsd=delta, change=change,
                  volumeUsd=volume, unitUsd=unit, evidenceFrom=peak["from"])
    if delta and (change is None or abs(change) >= 0.2 - float_info.epsilon):
        result["status"] = "increase" if delta > 0 else "decrease"
        result["driver"] = "volume" if abs(volume) >= abs(unit) else "unit"
        if unit > 0 and delta > 0:
            result["signal"] = _signal(a, b)
    return result
