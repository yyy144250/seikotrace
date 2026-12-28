import unittest

from seikotrace.analysis import analyze_context, compare_context


RATES = [dict(provider="demo", model="mini", input=2, cached=2, output=4)]


def record(index=1, size=100, tokens=50, status="ok", copies=1):
    base = dict(status="ok", startMs=0, durationMs=1)
    tool = dict(base, kind="tool", id="a"*16, name="search", outputBytes=size)
    model = dict(base, kind="model", id="b"*16, provider="demo", model="mini",
                 name="ask", usage=dict(input=tokens, output=2))
    run = dict(version=1, app="demo", environment="test", traceId=f"{index:032x}",
               name="inspect", status=status, startedAt=10, durationMs=1,
               spans=[tool, model, dict(model, id="c"*16)])
    source = dict(toolId=tool["id"], name="search", bytes=size,
                  preparedCopies=0, preparedRequests=0, preparedBytes=0,
                  sentCopies=2*copies, sentRequests=2, sentBytes=size*2*copies,
                  fields=[dict(name="rows", bytes=size-10)])
    events = [dict(stage="sent", toolIds=[tool["id"]]*copies, httpStatus=200,
                   requestIndex=i, unknown=0) for i in (2, 1)]
    flow = dict(version=1, dropped=0, sources=[source], events=events,
                transport=dict(attempts=2, returned=2, errors=0))
    return dict(version=1, run=run, flow=flow)


class AnalysisTests(unittest.TestCase):
    def test_copy_accounting_and_concurrent_return_order(self):
        sample = record(copies=3)
        result = analyze_context([sample], RATES)
        self.assertEqual((result["firstSeenBytes"], result["carriedBytes"], result["duplicateBytes"]),
                         (100, 100, 400))
        self.assertEqual((result["reviewBytes"], result["sentBytes"]), (500, 600))
        tool, = result["tools"]
        field, = tool["fields"]
        self.assertEqual(field, dict(name="rows", runs=1, eligibleRuns=1, outputs=1, compactBytes=90,
                                    sentCompactBytes=540, reviewCompactBytes=450))
        self.assertIn("同一次请求", tool["recommendation"])
        sample["flow"]["events"].reverse()
        self.assertEqual(analyze_context([sample], RATES), result)

    def test_partial_traffic_does_not_inflate_review(self):
        partial = record(2)
        partial["flow"]["events"][0]["unknown"] = 1
        unseen = record(3)
        unseen["flow"] = dict(version=1, dropped=0, sources=[], events=[])
        result = analyze_context(iter([record(), partial, unseen]))
        self.assertEqual((result["completeRuns"], result["partialRuns"], result["unobservedRuns"]),
                         (1, 1, 1))
        self.assertEqual((result["sentBytes"], result["reviewBytes"]), (400, 100))
        tool, = result["tools"]
        self.assertEqual((tool["runs"], tool["outputs"], tool["affectedRuns"]), (3, 2, 1))
        self.assertEqual(tool["fields"][0]["reviewCompactBytes"], 90)
        self.assertEqual(tool["fields"][0]["eligibleRuns"], 1)
        self.assertEqual(result["metrics"]["coverage"], "unknown")
        self.assertEqual(analyze_context([])["tools"], [])

    def test_scope_and_replay_guards(self):
        a = record()
        for changes in (dict(app="other"), dict(environment="prod"), dict(name="other"),
                        dict(traceId=a["run"]["traceId"])):
            b = record(2)
            b["run"].update(changes)
            with self.assertRaises(ValueError):
                compare_context(a, b)
            with self.assertRaises(ValueError):
                analyze_context([a, b])
        b = record(2)
        for sample in (a, b):
            sample["run"]["spans"][1]["requestId"] = "12345678-1234-1234-1234-123456789abc"
        with self.assertRaises(ValueError):
            compare_context(a, b)
        with self.assertRaises(ValueError):
            analyze_context([a, b])

    def test_independent_cost_token_and_byte_deltas(self):
        old = record()
        new = record(2, size=20, tokens=10)
        result = compare_context(old, new, RATES)
        self.assertEqual(result["verdict"], "observed")
        self.assertEqual((result["sentDeltaBytes"], result["reviewDeltaBytes"]), (-160, -80))
        self.assertEqual(result["inputDelta"], -80)
        self.assertAlmostEqual(result["costDeltaUsd"], -0.00016)
        self.assertEqual(result["tools"][0]["reviewDeltaBytes"], -80)
        unchanged = compare_context(old, record(2, size=20), RATES)
        self.assertEqual((unchanged["inputDelta"], unchanged["verdict"]), (0, "not_observed"))
        clipped = compare_context(old, record(3, size=18, tokens=9, status="error"), RATES)
        self.assertEqual(clipped["verdict"], "regression")
        self.assertIsNone(clipped["perSuccessDeltaUsd"])
        self.assertEqual(compare_context(old, new)["verdict"], "inconclusive")
        del new["run"]["spans"][1]["usage"]
        self.assertIsNone(compare_context(old, new, RATES)["inputDelta"])

    def test_cache_and_observation_gaps(self):
        for reason in ("local_cache", "unknown", "legacy", "dropped", "error"):
            new = record(2, size=20, tokens=10)
            flow, run = new["flow"], new["run"]
            if reason == "local_cache":
                flow["localHits"] = 1
                run["spans"].append(dict(run["spans"][1], id="d"*16, usage=dict(input=0, output=0)))
            elif reason == "unknown":
                flow["events"][0]["unknown"] = 1
            elif reason == "legacy":
                del flow["transport"]
            elif reason == "dropped":
                run["dropped"] = 1
            else:
                flow["events"][0]["httpStatus"] = 500
                flow["transport"]["errors"] = 1
                run["spans"][1]["status"] = "error"
            result = compare_context(record(), new, RATES)
            self.assertEqual(result["verdict"], "inconclusive")
            self.assertIn("incomplete_context", result["blockers"])
            self.assertIsNone(result["sentDeltaBytes"])
            self.assertEqual(result["tools"], [])
            if reason == "local_cache":
                self.assertIn(reason, result["blockers"])
                self.assertIsNone(result["inputDelta"])
                self.assertIsNone(result["costDeltaUsd"])

    def test_changed_models_and_unknown_business_result(self):
        new = record(2, size=20, tokens=10)
        new["run"]["spans"][1]["model"] = "other"
        rates = [*RATES, dict(RATES[0], model="other")]
        result = compare_context(record(), new, rates)
        self.assertEqual((result["verdict"], result["blockers"]), ("inconclusive", ["model_mix_changed"]))
        unknown = compare_context(record(), record(2, status="unknown"), rates)
        self.assertEqual(unknown["verdict"], "inconclusive")
