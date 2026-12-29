import json
import unittest

from seikotrace import locate_code
from test_analysis import record


TOOL = dict(kind="tool", name="search", file="src/lookup.py", line=18, symbol="Tools.search")
FIELD = dict(TOOL, kind="field", field="rows", line=32)


def manifest(*records):
    return dict(version=1, app="demo", environment="test", name="inspect", revision="workspace",
                traceIds=[r["run"]["traceId"] for r in records], entries=[TOOL.copy(), FIELD.copy()])


class CodeLocations(unittest.TestCase):
    def test_counts_distinct_runs_and_only_observed_labels(self):
        a, b, other = record(copies=3), record(2), record(3)
        step = dict(kind="step", name="prepare", id="d"*16, status="ok", startMs=0, durationMs=1)
        a["run"]["spans"].extend([step, dict(step, id="e"*16, name="free text"),
                                  dict(a["run"]["spans"][0], id="f"*16)])
        b["flow"]["sources"][0].pop("fields")
        data = manifest(a, b, other)
        data["entries"].extend([dict(TOOL, kind="step", name="ask"), dict(TOOL, name="unseen")])
        expected = dict(revision="workspace", locations=[dict(FIELD, runs=1), dict(TOOL, runs=2)],
                        missing=[dict(kind="step", name="prepare")])
        result = locate_code([b, a], data)
        self.assertEqual(result, expected)
        self.assertEqual(locate_code([a, b], json.dumps(data)), expected)
        data["entries"][0]["file"] = "changed.py"
        self.assertEqual(result, expected)
        data.update(entries=[dict(TOOL, kind="step", name="prepare")], revision="f"*64)
        result = locate_code([a], data)
        self.assertEqual(result["locations"], [dict(data["entries"][0], runs=1)])
        self.assertEqual(result["missing"], [dict(kind="field", name="search", field="rows"),
                                             dict(kind="tool", name="search")])

    def test_private_paths_and_invalid_entries(self):
        a = record()
        data = manifest(a)
        for path in ("/private/main.py", "C:/x.py", "a\\b.py", "a/b/../app.py", "./a.py", "lib//x.py",
                     "a..b.go", "a./b.js", ".env", "x", "go", "app.json", "x.py\n", "a/go", "x#1.js",
                     "https://example.net/app.js", "src/Sk-PRIVATE.py", "a"*64 + ".ts", "x"*94 + ".ts",
                     "abcde/"*40 + "x.ts", None):
            with self.subTest(path=path), self.assertRaises(ValueError):
                locate_code([a], dict(data, entries=[dict(TOOL, file=path)]))
        for change in (dict(name="bad name"), dict(field="rows"), dict(kind="model"), dict(kind="field"),
                       dict(kind="field", field=""), dict(extra=None), dict(symbol="u."), dict(symbol="a..b"),
                       dict(symbol="f"*64), dict(symbol="1bad"), dict(line=True), dict(line=0),
                       dict(line=10_000_001), dict(line=0.5), dict(line="1")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                locate_code([a], dict(data, entries=[dict(TOOL, **change)]))

    def test_manifest_and_input_bounds(self):
        a, b = record(), record(2)
        data = manifest(a, b)
        for change in (dict(extra=True), dict(version=True), dict(version=2), dict(app="elsewhere"),
                       dict(environment="prod"), dict(name="other"), dict(revision="HEAD"),
                       dict(revision="A"*40), dict(traceIds=[]), dict(traceIds=["0"*32, *data["traceIds"]]),
                       dict(traceIds=data["traceIds"]*2), dict(traceIds=["a"*32]), dict(entries=[]),
                       dict(entries=[TOOL, dict(TOOL, line=22)]),
                       dict(entries=[dict(TOOL, name=f"x{i}") for i in range(513)])):
            with self.assertRaises(ValueError):
                locate_code([a], dict(data, **change))
        for malformed in ('{"name":"PRIVATE",' + json.dumps(data)[1:], " "*1048576 + json.dumps(data),
                          '{"PRIVATE":', [], None):
            with self.assertRaisesRegex(ValueError, "^Invalid code map or context records$"):
                locate_code([a], malformed)
        for bad in ([], [a, a], [a, record(3)], [dict(a, extra="PRIVATE")], [a]*10_001):
            with self.assertRaises(ValueError):
                locate_code(bad, data)
        for row in (a, b):
            row["run"]["spans"][1]["requestId"] = "12345678-1234-1234-1234-123456789abc"
        with self.assertRaises(ValueError):
            locate_code([a, b], data)
