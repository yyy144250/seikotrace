import json
import unittest
from pathlib import Path

from seikotrace import analyze_spend

STEP = 300_000
SCOPE = dict(app="shop", environment="test", name="help")


def bucket(index, runs=10, cost=10, **fields):
    row = {"from": index * STEP, "until": (index + 1) * STEP, "runs": runs, "ok": runs,
           "error": 0, "canceled": 0, "unknown": 0, "modelCalls": runs, "metered": runs,
           "priced": runs, "dropped": 0, "input": 5 * runs, "output": runs, "cached": 0,
           "cacheReports": 0, "costUsd": cost}
    return {**row, **fields}


def check(*rows, start=0, end=4 * STEP, step=STEP):
    return analyze_spend(dict(scope=SCOPE, buckets=list(rows)),
                         start_ms=start, end_ms=end, step_ms=step)


class SpendTests(unittest.TestCase):
    def test_shared_contract(self):
        path = Path(__file__).resolve().parents[2] / "contracts/spend-v1.json"
        fixture = json.loads(path.read_text("utf8"))
        query = fixture["query"]
        for example in fixture["examples"]:
            with self.subTest(name=example["name"]):
                value = dict(scope=fixture["scope"], buckets=example["buckets"])
                self.assertEqual(analyze_spend(value, start_ms=query["from"], end_ms=query["until"],
                                               step_ms=query["step"]), example["expected"])

    def test_decomposition_counts_all_runs_and_breaks_peak_ties_by_recency(self):
        result = check(bucket(0), bucket(2, cost=12, ok=0, error=10), bucket(3, cost=12))
        self.assertEqual(result["status"], "increase")
        self.assertEqual(result["driver"], "volume")
        self.assertEqual(result["after"]["perRunUsd"], 1.2)
        self.assertEqual((result["deltaUsd"], result["volumeUsd"], result["unitUsd"]), (14, 10, 4))
        self.assertEqual(result["evidenceFrom"], 3 * STEP)
        self.assertIsNone(result["signal"])
        self.assertEqual(check(bucket(0), bucket(2, cost=8))["status"], "decrease")
        self.assertEqual(check(bucket(1), bucket(3, cost=11))["status"], "stable")
        self.assertIsNone(check(bucket(0, cost=0), bucket(2))["change"])
        self.assertEqual(check(bucket(0, cost=0), bucket(2, cost=0))["status"], "stable")

    def test_missing_data_precedes_sample_size_and_suppresses_extrapolation(self):
        rows = [bucket(0, runs=1, priced=0, cost=None), bucket(1, metered=8, priced=7),
                bucket(2, dropped=1)]
        for reason in ("dropped", "metering", "pricing"):
            result = check(*rows)
            self.assertEqual((result["status"], result["reason"]), ("partial", reason))
            self.assertEqual(result["evidenceFrom"], rows.pop()["from"])
            self.assertIsNone(result["before"]["perRunUsd"])
            for key in ("deltaUsd", "change", "unitUsd", "volumeUsd", "signal", "driver"):
                self.assertIsNone(result[key])

    def test_insufficient_data_and_clipped_odd_window(self):
        self.assertEqual(check(start=1, end=2 * STEP + 1)["reason"], "window")
        self.assertEqual(check(bucket(0, runs=9), bucket(3))["reason"], "sample")
        empty = bucket(0, cost=None, modelCalls=0, metered=0, priced=0, input=0, output=0)
        self.assertEqual(check(empty, bucket(2))["reason"], "calls")
        result = check({**bucket(0), "from": 1}, bucket(1, dropped=1), bucket(2), bucket(5),
                       bucket(6, until=6 * STEP + 1), start=1, end=6 * STEP + 1)
        self.assertEqual(result["status"], "stable")
        self.assertEqual(result["before"]["from"], 2 * STEP)
        self.assertEqual(result["after"]["until"], 6 * STEP)

    def test_signals_require_rising_unit_spend(self):
        before = bucket(0, cached=30, cacheReports=10)
        for signal, fields in (("input", dict(input=60)), ("output", dict(output=12)),
                               (None, dict(cached=19, cacheReports=9))):
            self.assertEqual(check(before, bucket(3, cost=12, **fields))["signal"], signal)
            self.assertIsNone(check(before, bucket(3, cost=8, **fields))["signal"])

    def test_invalid_summaries_and_overflow(self):
        with self.assertRaises(ValueError):
            check(step=1)
        for rows in ([bucket(0), bucket(0)], [bucket(1, extra="PRIVATE")],
                     [bucket(0, input=2**53-1), bucket(1)], [bucket(0, cost=10**500)],
                     [bucket(0, cost=1e308), bucket(1, cost=1e308)],
                     [bucket(0, cost=1e-300), bucket(2, cost=1e300)]):
            with self.assertRaises(ValueError) as caught:
                check(*rows)
            self.assertNotIn("PRIVATE", str(caught.exception))
