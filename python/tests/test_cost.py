import unittest

from seikotrace.cost import summarize


RATE = dict(provider="local", model="org/demo", input=2, cached=1, output=4)


def call(i=1, **changes):
    span = dict(id=f"{i:016x}", name="ask", kind="model", status="ok", startMs=0, durationMs=7,
                provider="local", model="org/demo", usage=dict(input=1000, output=100, cached=400, reasoning=80))
    span.update(changes)
    return span


def run(i=1, **changes):
    value = dict(version=1, app="audit", environment="dev", traceId=f"{i:032x}", name="inspect",
                 status="ok", startedAt=100, durationMs=12, spans=[call()])
    value.update(changes)
    return value


class CostTests(unittest.TestCase):
    def test_replays_and_scope(self):
        shared = [call(requestId="11111111-2222-3333-4444-555555555555")]
        for rows in ([run(), run()], [run(spans=shared), run(2, spans=shared)],
                     [run(), run(2, app="test")], [run(), run(2, environment="prod")],
                     [run(spans=[call(prompt="private")])]):
            with self.assertRaises(ValueError):
                summarize(rows, [RATE])
        # Identical span IDs and content across independent operations are legal.
        result = summarize(iter([run(), run(2, name="other")]), [RATE])
        self.assertEqual(result["modelCalls"], 2)
        self.assertEqual(result["costUsd"], 0.004)
        self.assertEqual(result["perSuccessUsd"], 0.002)

    def test_rate_boundaries_and_precision(self):
        for value in (-1, 10**6 + 1, float("nan"), float("inf"), True, None, "1", 1e-7):
            for key in ("input", "cached", "output"):
                with self.assertRaises(ValueError):
                    summarize([], [{**RATE, key: value}])
        for bad in (None, {}, [None], [RATE, RATE], [dict(RATE, model="sk-key")],
                    [dict(RATE, provider="")], [dict(provider="local", model="v1")]):
            with self.assertRaises(ValueError):
                summarize([], bad)
        single = [call(usage=dict(input=1, cached=0, output=0))]
        rows = (run(i, spans=single) for i in range(1, 1001))
        self.assertEqual(summarize(rows, [dict(RATE, input=1e-6)])["costUsd"], 1e-9)
        large = [call(usage=dict(input=10**9, cached=0, output=10**9))]
        rates = [dict(RATE, input=10**6, output=10**6)]
        self.assertEqual(summarize([run(spans=large)], rates)["costUsd"], 2 * 10**9)

    def test_missing_cache_and_reported_zero(self):
        rows = [run(spans=[call(usage=dict(input=1000, output=100))])]
        result = summarize(rows, [RATE])
        self.assertEqual(result["missingCache"], 1)
        self.assertIsNone(result["costUsd"])
        self.assertEqual(result["cacheReports"], 0)
        self.assertEqual(summarize(rows, [dict(RATE, cached=2)])["costUsd"], 0.0024)
        self.assertEqual(summarize([run(spans=[call(usage=dict(input=0, output=1))])],
                                   [RATE])["costUsd"], 0.000004)
        free = summarize(rows, [dict(RATE, input=0, output=0, cached=0)])
        self.assertEqual((free["costUsd"], free["perSuccessUsd"], free["coverage"]), (0, 0, "full"))

    def test_partial_pricing(self):
        unmetered = call(2)
        del unmetered["usage"]
        spans = [call(), unmetered, call(3, provider="Local"), call(4, usage=dict(input=10, output=1)),
                 call(5, usage=dict(input=0, output=0, cached=0))]
        result = summarize([run(spans=spans)], [RATE])
        expected = dict(modelCalls=5, metered=4, missingRate=1, missingCache=1, priced=2,
                        input=2010, output=201, cached=800, reasoning=160, cacheReports=3,
                        reasoningReports=2, costUsd=0.002, coverage="partial", perSuccessUsd=None)
        self.assertEqual({k: result[k] for k in expected}, expected)
        self.assertEqual([(m["provider"], m["coverage"]) for m in result["models"]],
                         [("local", "partial"), ("Local", "unknown")])
        for rows in ([], [run(spans=[])], [run(spans=[unmetered])]):
            result = summarize(rows, [RATE])
            self.assertEqual(result["coverage"], "unknown")
            self.assertIsNone(result["costUsd"])

    def test_all_attempts_count_toward_cost(self):
        failed = run(2, status="error", spans=[call(status="error")])
        canceled = run(3, status="canceled", spans=[call(status="canceled")])
        result = summarize([run(), failed, canceled], [RATE])
        self.assertEqual((result["modelErrors"], result["costUsd"], result["perSuccessUsd"]),
                         (1, 0.006, 0.006))
        for rows in ([failed, canceled], [run(), run(2, status="unknown")]):
            self.assertIsNone(summarize(rows, [RATE])["perSuccessUsd"])
        partial = summarize([run(dropped=1)], [RATE])
        self.assertEqual(partial["models"][0]["coverage"], "partial")
        self.assertEqual(partial["stages"][0]["coverage"], "partial")
        self.assertEqual(partial["costUsd"], 0.002)
        self.assertIsNone(partial["perSuccessUsd"])

    def test_immediate_parent_and_stable_ties(self):
        step = dict(id="a"*16, kind="step", name="review", status="ok", startMs=0, durationMs=12)
        tool = dict(step, kind="tool", id="b"*16, parentId=step["id"])
        first = run(spans=[call(parentId=tool["id"]), call(2, parentId=step["id"]), tool, step])
        second = run(2, spans=[call(provider="other")])
        result = summarize([first, second], [RATE, dict(RATE, provider="other", output=14)])
        self.assertEqual((result["toolCalls"], result["durationMs"], result["costUsd"]), (1, 24, 0.007))
        self.assertEqual([(s["kind"], s["name"], s["costUsd"]) for s in result["stages"]],
                         [("model", "ask", 0.003), ("tool", "review", 0.002), ("step", "review", 0.002)])
        self.assertEqual([(m["provider"], m["modelCalls"]) for m in result["models"]],
                         [("local", 2), ("other", 1)])
