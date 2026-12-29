import unittest

from seikotrace import verify_optimization
from test_analysis import record, RATES


def case(index, key="a", **opts):
    return dict(caseId=key, record=record(index, **opts))


class VerificationTests(unittest.TestCase):
    def test_outcomes_by_case_not_position(self):
        before = [case(1), case(2, "b", status="error")]
        after = [case(3, "b", status="error"), case(4, tokens=10)]
        result = verify_optimization(before, after, RATES)
        self.assertEqual(result["verdict"], "observed")
        self.assertEqual(result["after"]["perSuccessUsd"], result["after"]["costUsd"])
        self.assertEqual([r["caseId"] for r in result["cases"]], ["a", "b"])
        self.assertEqual(verify_optimization(before, after, RATES, "context")["verdict"], "not_observed")
        after[1] = case(4, tokens=10, size=20)
        self.assertEqual(verify_optimization(before, after, RATES, "context")["verdict"], "observed")
        after = [case(3, "b"), case(4, tokens=10, status="error")]
        self.assertEqual(verify_optimization(before, after, RATES)["verdict"], "regression")

    def test_blockers(self):
        for status, reason in (("unknown", "unknown_outcome"), ("canceled", "canceled")):
            v = verify_optimization([case(1, status=status)], [case(2, tokens=10)], RATES)
            self.assertIn(reason, v["blockers"])
            self.assertEqual(v["verdict"], "inconclusive")
        self.assertIsNone(verify_optimization([case(1)], [case(2)])["change"])
        b = case(2, tokens=10)
        spans = b["record"]["run"]["spans"]
        spans.append(dict(spans[1], id="d"*16, usage=dict(input=0, output=0)))
        b["record"]["flow"]["localHits"] = 1
        result = verify_optimization([case(1)], [b], RATES)
        self.assertIsNone(result["cases"][0]["inputDelta"])
        self.assertIsNone(result["after"]["costUsd"])
        self.assertIsNone(result["deltaUsd"])

    def test_invalid_pairs(self):
        for rows in ([], [case(1)], [case(2, "b")], [case(2), case(3)], [case(2, "bad/key")]):
            with self.assertRaises(ValueError):
                verify_optimization([case(1)], rows, RATES)
        with self.assertRaises(ValueError):
            verify_optimization([case(1)], [case(2)], RATES, "invalid")

    def test_small_reduction_on_large_common_bill(self):
        before, after = case(1, tokens=2), case(2, tokens=1)
        for item in (before, after):
            item["record"]["run"]["spans"][1]["usage"]["output"] = 10**9
        rates = [dict(RATES[0], input=0.000001, cached=0.000001, output=10**6)]
        result = verify_optimization([before], [after], rates)
        self.assertEqual(result["verdict"], "observed")
        self.assertEqual(result["deltaUsd"], -2e-12)
        self.assertEqual(result["perSuccessDeltaUsd"], -2e-12)
        self.assertEqual(result["cases"][0]["costDeltaUsd"], -2e-12)
        with self.assertRaises(ValueError):
            verify_optimization([dict(before, extra=True)], [after], rates)
