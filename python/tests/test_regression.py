import json
import unittest

from seikotrace import check_regression, verify_optimization
from test_analysis import RATES
from test_verification import case


POLICY = dict(version=1, minPairs=1, maxCostBps=0)
INPUT_ONLY = [dict(RATES[0], output=0)]


class RegressionTests(unittest.TestCase):
    def test_limits_are_inclusive_and_ordered(self):
        before = [case(1, "b", tokens=100), case(2, tokens=100)]
        after = [case(3, tokens=105, size=105), case(4, "b", tokens=105, size=105)]
        policy = dict(POLICY, caseIds=["b", "a"], maxCostBps=500, maxCaseCostBps=500,
                      maxInputBps=500, maxReviewBps=500)
        passed = check_regression(before, after, INPUT_ONLY, json.dumps(policy))
        self.assertEqual(passed, dict(version=1, policy=policy, status="pass", blockers=[], violations=[],
                         verification=verify_optimization(before, after, INPUT_ONLY, "context")))
        after = [case(3, "b", tokens=106, size=106), case(4, tokens=106, size=106)]
        failed = check_regression(before, after, INPUT_ONLY, policy)
        self.assertEqual(failed["status"], "fail")
        self.assertEqual(failed["violations"], [dict(rule="total_cost"), dict(rule="success_cost"),
                         dict(rule="input"), dict(rule="review"), dict(rule="case_cost", caseId="a"),
                         dict(rule="case_cost", caseId="b")])
        policy["caseIds"].clear()
        self.assertEqual(failed["policy"]["caseIds"], ["b", "a"])
        self.assertNotRegex(json.dumps(failed), r"traceId|requestId|[0-9a-f]{32}")

    def test_zero_baseline_and_small_change_on_large_bill(self):
        a, b = case(1, tokens=0), case(2, tokens=0)
        policy = dict(POLICY, maxCaseCostBps=0)
        self.assertEqual(check_regression([a], [b], INPUT_ONLY, policy)["status"], "pass")
        b = case(2, tokens=1)
        self.assertEqual(check_regression([a], [b], INPUT_ONLY, policy)["status"], "fail")
        for row in (a, b):
            row["record"]["run"]["spans"][1]["usage"]["output"] = 10**9
        rates = [dict(RATES[0], input=0.000001, cached=0.000001, output=10**6)]
        result = check_regression([a], [b], rates, policy)
        self.assertEqual(result["verification"]["deltaUsd"], 2e-12)
        self.assertEqual([v["rule"] for v in result["violations"]], ["total_cost", "success_cost", "case_cost"])

    def test_recovered_cases_and_individual_overruns(self):
        before = [case(1, tokens=100), case(2, "b", tokens=100, status="error")]
        after = [case(3, tokens=150), case(4, "b", tokens=100)]
        result = check_regression(before, after, INPUT_ONLY, POLICY)
        self.assertEqual(result["violations"], [dict(rule="total_cost")])
        after[1] = case(4, "b", tokens=10)
        result = check_regression(before, after, INPUT_ONLY, dict(POLICY, maxCaseCostBps=0))
        self.assertEqual(result["violations"], [dict(rule="case_cost", caseId="a")])

    def test_business_regression_wins_over_missing_evidence(self):
        before = [case(1, "b"), case(2)]
        after = [case(3, "b", status="error"), case(4, status="canceled")]
        result = check_regression(before, after, [], dict(POLICY, minPairs=3, caseIds=["z"]))
        self.assertEqual(result["status"], "fail")
        self.assertEqual(result["violations"], [dict(rule="business", caseId=k) for k in ("a", "b")])
        self.assertEqual(result["blockers"], ["incomplete_cost", "no_success", "canceled",
                                              "min_pairs", "case_set"])

    def test_incomparable_pairs_skip_all_budget_limits(self):
        a, b = case(1), case(2, tokens=100)
        for blocker, policy, rates in (("min_pairs", dict(POLICY, minPairs=2), RATES),
                                       ("case_set", dict(POLICY, caseIds=["other"]), RATES),
                                       ("incomplete_cost", POLICY, [])):
            result = check_regression([a], [b], rates, policy)
            self.assertEqual((result["status"], result["blockers"], result["violations"]),
                             ("inconclusive", [blocker], []))
        b["record"]["flow"].pop("transport")
        self.assertEqual(check_regression([a], [b], RATES, POLICY)["status"], "fail")
        result = check_regression([a], [b], RATES, dict(POLICY, maxReviewBps=0))
        self.assertEqual(result["blockers"], ["incomplete_context"])
        b["record"]["run"]["spans"][1]["model"] = "other"
        rates = [*RATES, dict(RATES[0], model="other")]
        result = check_regression([a], [b], rates, POLICY)
        self.assertEqual(result["blockers"], ["model_mix_changed"])
        self.assertEqual(result["violations"], [])

    def test_strict_policies_and_case_labels(self):
        for bad in (None, {}, {"version": 1}, dict(POLICY, version=True), dict(POLICY, version=2),
                    dict(POLICY, minPairs=0), dict(POLICY, minPairs=501), dict(POLICY, maxCostBps=1.1),
                    dict(POLICY, extra=True), dict(POLICY, maxReviewBps=False), dict(POLICY, caseIds=[]),
                    dict(POLICY, caseIds=["a", "a"]), dict(POLICY, caseIds=["sk-private"]),
                    dict(POLICY, caseIds=["x"*32, "f"*32]), dict(POLICY, maxCaseCostBps=1_000_001),
                    dict(POLICY, maxInputBps=-1), dict(POLICY, maxCostBps=None),
                    '{"version":1,' + json.dumps(POLICY)[1:], " "*1048576 + json.dumps(POLICY)):
            with self.assertRaisesRegex(ValueError, "^Invalid regression"):
                check_regression([case(1)], [case(2)], RATES, bad)
        for key in ("f"*32, "12345678-1234-1234-1234-123456789abc", "sk-private"):
            with self.assertRaises(ValueError):
                check_regression([case(1, key)], [case(2, key)], RATES, POLICY)
        with self.assertRaises(ValueError):
            check_regression([case(1)], [case(2)], [dict(RATES[0], private=True)], POLICY)
        with self.assertRaises(ValueError):
            check_regression([case(1)], [dict(case(2), report={})], RATES, POLICY)
