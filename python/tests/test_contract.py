import unittest
from copy import deepcopy

from seikotrace.contract import (
    clean_usage, parse_context_record, parse_run, valid_field_label, valid_key, valid_name,
)


TOOL = "a" * 16
MODEL = "b" * 16
STEP = "c" * 16


def sample():
    run = dict(version=1, app="audit", environment="dev", traceId="f" * 32,
               name="检查", status="error", startedAt=100, durationMs=20, spans=[
        dict(id=MODEL, parentId=STEP, kind="model", provider="demo", model="team/v1",
             name="ask", status="ok", startMs=1, durationMs=10, usage=dict(input=10, output=4),
             requestId="01234567-0123-0123-0123-0123456789ab"),
        dict(id=STEP, kind="step", name="plan", status="ok", startMs=0, durationMs=12),
        dict(id=TOOL, kind="tool", name="read", status="ok", startMs=0, durationMs=1,
             outputBytes=10, repeated=False),
    ])
    source = dict(toolId=TOOL, name="read", bytes=10, fields=[dict(name="n", bytes=21)],
                  preparedCopies=2, preparedRequests=1, preparedBytes=20,
                  sentCopies=1, sentRequests=1, sentBytes=10)
    flow = dict(version=1, dropped=0, sources=[source], events=[
        dict(stage="prepared", modelId=MODEL, toolIds=[TOOL, TOOL], unknown=1),
        dict(stage="sent", requestIndex=1, httpStatus=200, toolIds=[TOOL], unknown=0),
    ], transport=dict(attempts=1, returned=1, errors=0))
    return dict(version=1, run=run, flow=flow)


class ContractTests(unittest.TestCase):
    def test_labels_and_runtime_counters(self):
        self.assertTrue(valid_name("检查 Ⅳ: team/v2"))
        self.assertTrue(valid_key("app.v1_0"))
        for label in ("team_sk-private", "Bearer value", "authorization:x", "a"*64,
                      "a//b", "a..b", "a:/b", "x ", "/x", "x/", "🐍", "x\n", None):
            self.assertFalse(valid_name(label))
        for label in ("中文", "x/y", "a"*65, "sk-private", "g_SK-secret", True):
            self.assertFalse(valid_key(label))
        for label in ("constructor", "toString", "prototype", "__proto__", "hasOwnProperty"):
            self.assertFalse(valid_field_label(label))
        self.assertEqual(clean_usage(dict(input=1.0, output=2, cached=2, reasoning=2, text="private")),
                         dict(input=1, output=2, reasoning=2))
        for bad in (None, True, -1, 10**9+1, 1.5, float("nan"), float("inf"), "0"):
            self.assertIsNone(clean_usage(dict(input=bad, output=0)))

    def test_detached_snapshot(self):
        raw = sample()
        record = parse_context_record(raw)
        self.assertEqual(record, raw)
        record["run"]["spans"][0]["usage"]["input"] = 0
        record["flow"]["events"][0]["toolIds"].pop()
        record["flow"]["sources"][0]["fields"][0]["name"] = "changed"
        record["flow"]["transport"]["errors"] = 1
        self.assertEqual(raw, sample())
        raw["run"]["startedAt"] = 1.0
        self.assertIs(type(parse_run(raw["run"])["startedAt"]), int)

    def test_invalid_runs(self):
        for patch in (dict(version=True), dict(traceId="0"*32), dict(startedAt=2**53),
                      dict(status="done"), dict(durationMs=86_400_001), dict(app="sk-secret"),
                      dict(name=" Bearer secret"), dict(payload="secret"), dict(spans=[None]*257)):
            with self.assertRaisesRegex(ValueError, "^Invalid SeikoTrace run$"):
                parse_run({**sample()["run"], **patch})
        for index, patch in (
            (0, dict(parentId="d"*16)), (1, dict(parentId=MODEL)), (1, dict(id=TOOL)),
            (0, dict(usage=dict(input=0, output=1, cached=1))),
            (0, dict(usage=dict(input=1, output=1, reasoning=True))),
            (0, dict(usage=dict(input=1, output=1, prompt="secret"))),
            (0, dict(usage=dict(input=1))), (0, dict(requestId="bad")),
            (0, dict(durationMs=20)), (1, dict(outputBytes=10)),
            (1, dict(provider=None)), (2, dict(repeated=1)), (2, dict(outputBytes=True)),
        ):
            run = sample()["run"]
            run["spans"][index].update(patch)
            with self.assertRaisesRegex(ValueError, "^Invalid SeikoTrace run$"):
                parse_run(run)
        run = sample()["run"]
        run["spans"].append({**run["spans"][0], "id": "d"*16})
        with self.assertRaises(ValueError):
            parse_run(run)

    def reject(self, raw):
        with self.assertRaisesRegex(ValueError, "^Invalid SeikoTrace context record$"):
            parse_context_record(raw)

    def test_invalid_context(self):
        class Unsafe(dict):
            def copy(self):
                raise AssertionError("private")

        for bad in (None, [], Unsafe(sample()), dict(sample(), prompt="private")):
            self.reject(bad)
        for path, changes in (
            (("run", "spans", 2), dict(status="error", outputBytes=11)),
            (("flow",), dict(dropped=-1, localHits=1, events=[None]*513, sources=[])),
            (("flow", "sources", 0), dict(toolId=MODEL, name="other", bytes=11, ref="private",
                                          preparedCopies=1, preparedRequests=2, preparedBytes=10,
                                          sentCopies=True, sentRequests=0, sentBytes=20, fields=[])),
            (("flow", "sources", 0, "fields", 0), dict(bytes=1000, name="constructor", value="private")),
            (("flow", "events", 0), dict(modelId=TOOL, requestIndex=1, httpStatus=200,
                                         unknown=0.5, toolIds=[TOOL]*257, content="private")),
            (("flow", "events", 1), dict(modelId=MODEL, httpStatus=600, requestIndex=2,
                                         toolIds=[STEP], unknown=True)),
            (("flow", "transport"), dict(errors=1, attempts=2, returned=0, headers="private")),
        ):
            for key, value in changes.items():
                with self.subTest(path=path, key=key):
                    raw = sample()
                    row = raw
                    for part in path:
                        row = row[part]
                    row[key] = value
                    self.reject(raw)

    def test_legacy_gaps_and_out_of_order_returns(self):
        raw = sample()
        flow = raw["flow"]
        del flow["transport"]
        flow["events"][1]["requestIndex"] = 2
        self.reject(raw)
        flow["dropped"] = 1
        self.assertEqual(parse_context_record(raw), raw)
        flow["dropped"] = 0
        flow["events"].append(dict(stage="sent", requestIndex=1, httpStatus=429, unknown=0, toolIds=[]))
        self.assertEqual(parse_context_record(raw), raw)
        flow["transport"] = dict(attempts=2, returned=2, errors=1)
        self.reject(raw)
        raw["run"]["dropped"] = 1
        self.assertEqual(parse_context_record(raw), raw)
        flow["events"][-1]["requestIndex"] = 2
        self.reject(raw)

    def test_local_cache_hits(self):
        raw = sample()
        models = raw["run"]["spans"]
        hit = deepcopy(models[0])
        del hit["requestId"]
        hit.update(id="d"*16, usage=dict(input=0, output=0))
        models.append(hit)
        self.reject(raw)
        raw["flow"]["localHits"] = 1
        self.assertEqual(parse_context_record(raw), raw)
        hit["status"] = "error"
        self.reject(raw)
