import json
from pathlib import Path
import unittest

from seikotrace.diagnosis import diagnose_cost


FIXTURE = (Path(__file__).resolve().parents[2] / "contracts/context-v1.json").read_text("utf-8")
RATES = [dict(provider="demo", model="mini", input=2, cached=1, output=4)]


def sample(start=1, count=10, *, size=18, extra=0):
    rows = []
    for index in range(start, start + count):
        row = json.loads(FIXTURE)
        row["run"]["traceId"] = f"{index:032x}"
        _, tool, model, _ = row["run"]["spans"]
        model["usage"]["input"] += extra
        tool["outputBytes"] = size
        source, = row["flow"]["sources"]
        source.update(bytes=size, preparedBytes=2 * size, sentBytes=3 * size)
        source["fields"][0]["bytes"] = size - 9
        rows.append(row)
    return rows


class DiagnosisTests(unittest.TestCase):
    def test_volume_unit_and_three_independent_breakdowns(self):
        after = sample(11, 15, extra=50)
        for row in after:
            row["run"]["spans"][2]["usage"].update(cached=20, output=20)
        result = diagnose_cost(iter(sample()), iter(after), RATES)
        self.assertEqual(result["issues"], [])
        self.assertEqual(result["advice"], ["input", "cache", "output"])
        self.assertAlmostEqual(result["volumeUsd"], 5 * 488e-6)
        self.assertAlmostEqual(result["unitUsd"], 15 * 160e-6)
        self.assertAlmostEqual(result["deltaUsd"], result["volumeUsd"] + result["unitUsd"])
        self.assertAlmostEqual(result["perRunDeltaUsd"], 160e-6)
        self.assertEqual(result["stages"][0]["name"], "check")
        self.assertEqual([r["kind"] for r in result["tokens"]], ["uncached", "cached", "output"])
        for group in ("models", "stages", "tokens"):
            for amount, expected in (("beforeUsd", 488e-6), ("afterUsd", 648e-6), ("deltaUsd", 160e-6)):
                self.assertAlmostEqual(sum(r[amount] for r in result[group]), expected)

    def test_preserves_tiny_changes_on_large_totals(self):
        before, after = sample(), sample(11)
        rates = [dict(RATES[0], input=0.000001, output=10**6)]
        for row in before + after:
            row["run"]["spans"][2]["usage"]["output"] = 10**9
        after[0]["run"]["spans"][3]["usage"]["input"] += 1
        result = diagnose_cost(before, after, rates)
        self.assertEqual(result["deltaUsd"], 1e-12)
        for group in ("models", "stages", "tokens"):
            self.assertAlmostEqual(result[group][0]["deltaUsd"], 1e-13, places=22)
        self.assertEqual(result["advice"], ["input", "cache"])

    def test_unknown_free_and_partial_are_distinct(self):
        before, after = sample(), sample(11, extra=10)
        unknown = diagnose_cost(before, after)
        self.assertIn("pricing", unknown["issues"])
        self.assertIsNone(unknown["before"]["costUsd"])
        free = diagnose_cost(before, after, [dict(RATES[0], input=0, cached=0, output=0)])
        self.assertEqual(free["before"]["costUsd"], 0)
        self.assertEqual(free["deltaUsd"], 0)
        self.assertEqual(free["advice"], [])
        del after[0]["run"]["spans"][2]["usage"]["cached"]
        result = diagnose_cost(before, after, RATES)
        self.assertEqual(result["issues"], ["missing_cache", "cache_unknown"])
        self.assertGreater(result["after"]["costUsd"], 0)
        self.assertIsNone(result["after"]["perRunUsd"])
        self.assertIsNone(result["deltaUsd"])
        same = diagnose_cost(before, after, [dict(RATES[0], cached=2)])
        self.assertEqual(same["issues"], ["cache_unknown"])
        self.assertEqual([r["kind"] for r in same["tokens"]], ["input", "output"])
        self.assertIsNotNone(same["deltaUsd"])
        self.assertEqual(same["advice"], [])

    def test_insufficient_samples_and_evidence_gaps(self):
        self.assertEqual(diagnose_cost([], [], RATES)["issues"], ["sample", "calls"])
        for reason in ("sample", "calls", "dropped", "metering", "local_cache"):
            with self.subTest(reason=reason):
                after = sample(11)
                run, flow = after[0]["run"], after[0]["flow"]
                if reason == "sample":
                    after.pop()
                elif reason == "calls":
                    run["spans"] = []
                    after[0]["flow"] = dict(version=1, sources=[], events=[], dropped=0)
                elif reason == "dropped":
                    run["dropped"] = 1
                elif reason == "metering":
                    del run["spans"][2]["usage"]
                else:
                    flow["localHits"] = 1
                    run["spans"].append(dict(run["spans"][2], id="a"*16, usage=dict(input=0, output=0, cached=0)))
                result = diagnose_cost(sample(), after, RATES)
                self.assertIn(reason, result["issues"])
                for key in ("deltaUsd", "volumeUsd", "unitUsd", "perRunDeltaUsd"):
                    self.assertIsNone(result[key])
                for key in ("models", "stages", "tokens", "advice", "tools"):
                    self.assertEqual(result[key], [])
                self.assertIsNotNone(result["before"]["perRunUsd"])
                self.assertEqual(result["after"]["perRunUsd"] is None, reason != "sample")

    def test_unpaired_change_is_not_a_claim_of_savings(self):
        before, after = sample(extra=100), sample(11)
        after[0]["run"]["status"] = "error"
        after[1]["run"]["spans"][2]["status"] = "error"
        after[2]["run"]["spans"][2]["model"] = "large"
        after[2]["run"]["spans"][0]["name"] = "other"
        result = diagnose_cost(before, after, [*RATES, dict(RATES[0], model="large")])
        self.assertEqual(result["issues"], ["outcome", "model_error", "model_mix", "context"])
        self.assertLess(result["deltaUsd"], 0)
        self.assertEqual(result["advice"], [])
        self.assertNotIn("verdict", result)
        self.assertEqual(len(result["models"]), 2)
        self.assertEqual(len(result["stages"]), 2)

    def test_tool_evidence_never_prices_bytes_or_a_single_outlier(self):
        before = sample()
        larger = sample(11, size=2048)
        same = diagnose_cost(before, larger, RATES)
        self.assertEqual((same["deltaUsd"], same["tools"]), (0, []))
        after = sample(11, size=2048, extra=50)
        result = diagnose_cost(before, after, RATES)
        tool, = result["tools"]
        self.assertEqual(tool, dict(name="lookup", beforeBytes=36, afterBytes=4096,
                                   deltaBytes=4060, affectedRuns=10, action="duplicate",
                                   field=dict(name="rows", reviewCompactBytes=40780, eligibleRuns=10)))
        after[0] = sample(11, 1, size=100_000, extra=50)[0]
        outlier = diagnose_cost(before, after, RATES)
        self.assertEqual(outlier["tools"], [])
        self.assertEqual(result["deltaUsd"], outlier["deltaUsd"])
        after[0]["flow"]["events"][1]["unknown"] = 1
        partial = diagnose_cost(before, after, RATES)
        self.assertEqual(partial["issues"], ["context"])
        self.assertEqual(partial["advice"], [])

    def test_single_rate_snapshot_and_carry_across_calls(self):
        rates = [RATES[0].copy()]

        def before():
            yield from sample()
            rates[0]["input"] = 0

        after = sample(11, size=2048)
        for row in after:
            run, flow = row["run"], row["flow"]
            run["spans"].append(dict(run["spans"][3], id="a"*16))
            flow["transport"].update(attempts=3, returned=3)
            flow["events"][-1]["toolIds"].pop()
            flow["events"].append(dict(flow["events"][-1], requestIndex=3))
            flow["sources"][0]["sentRequests"] = 3
        result = diagnose_cost(before(), after, rates)
        self.assertEqual(result["advice"], ["calls", "input", "cache", "output"])
        self.assertEqual(result["tools"][0]["action"], "carry")
        self.assertEqual(result["after"]["costUsd"], 10 * (488 + 288) / 10**6)
        self.assertEqual(result["deltaUsd"], 10 * 288 / 10**6)

    def test_scope_replays_and_contract_validation(self):
        before = sample()
        with self.assertRaises(ValueError):
            diagnose_cost(before, before, RATES)
        for key in ("app", "environment", "name"):
            after = sample(11)
            for row in after:
                row["run"][key] = "other"
            with self.assertRaises(ValueError):
                diagnose_cost(before, after, RATES)
        after = sample(11)
        for row in (before[0], after[-1]):
            row["run"]["spans"][2]["requestId"] = "12345678-1234-1234-1234-123456789abc"
        with self.assertRaises(ValueError):
            diagnose_cost(before, after, RATES)
        with self.assertRaises(ValueError):
            diagnose_cost(before, sample(11), RATES * 2)
        with self.assertRaises(ValueError):
            diagnose_cost(before, [dict(sample(11)[0], prompt="forbidden")], RATES)

    def test_oversize_side_fails_instead_of_reporting_a_truncated_window(self):
        from unittest.mock import patch

        def rows():
            yield from sample(count=3)
            self.fail("must stop consuming on overflow")

        with patch("seikotrace.analysis._MAX_WINDOW_RUNS", 2):
            with self.assertRaisesRegex(ValueError, "window too large"):
                diagnose_cost(rows(), [], RATES)

    def test_tool_cardinality_matches_the_workbench(self):
        def records():
            for index, row in enumerate(sample(count=17)):
                spans = row["run"]["spans"]
                for tool in range(241):
                    spans.append(dict(kind="tool", name=f"name{index}_{tool}", id=f"{tool+1:016x}",
                                      status="ok", startMs=0, durationMs=1))
                yield row

        with self.assertRaisesRegex(ValueError, "window too large"):
            diagnose_cost([], records(), RATES)
