import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from seikotrace import Journal, verify_optimization
from seikotrace.__main__ import main
from test_analysis import RATES, record


def save(path, value):
    path.write_text(json.dumps(value), encoding="utf-8")
    path.chmod(0o600)


@unittest.skipUnless(os.name == "posix", "private journals require POSIX")
class VerifyCLI(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix="private-")
        self.addCleanup(work.cleanup)
        root = Path(work.name)
        self.logs = [root / "left", root / "right"]
        self.cases, self.rates = root / "cases.json", root / "rates.json"
        self.rows = [record(), record(2, size=20, tokens=10), record(3, size=15, tokens=5, status="error"),
                     record(4), record(5, size=20, tokens=10), record(6)]
        self.rows[-1]["run"]["app"] = "unrelated"
        for i, row in enumerate(reversed(self.rows)):
            Journal(self.logs[i % 2]).append(row)
        self.ids = [row["run"]["traceId"] for row in self.rows]
        self.manifest = [
            dict(caseId="a", baseline=self.ids[0], optimized=self.ids[1], clipped=self.ids[2]),
            dict(caseId="b", baseline=self.ids[3], optimized=self.ids[4]),
        ]
        save(self.cases, self.manifest)
        save(self.rates, RATES)
        self.args = [self.logs[0], "--cases", self.cases, self.logs[1], "--rates", self.rates]

    def output(self, *args):
        with redirect_stdout(io.StringIO()) as out:
            main(["verify", *map(str, args)])
        self.assertNotRegex(out.getvalue(), r"private|traceId|toolId|[a-f0-9]{32}")
        return out.getvalue()

    def reject(self, *args):
        with redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()) as out:
            with self.assertRaises(SystemExit) as caught:
                main(["verify", *map(str, args)])
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(out.getvalue(), "")
        self.assertNotRegex(err.getvalue(), r"private-|PRIVATE|[a-f0-9]{32}")

    def test_choose_explicit_pairs_across_shards(self):
        def case(name, index):
            return dict(caseId=name, record=self.rows[index])

        default = json.loads(self.output(*self.args, "--json"))
        self.assertEqual(default, verify_optimization([case("a", 0), case("b", 3)],
                                                     [case("a", 1), case("b", 4)], RATES))
        args = [*self.args, "--goal", "context"]
        self.assertIn("达到验证目标", self.output(*args, "--candidate", "optimized"))
        clipped = [*args, "--candidate", "clipped"]
        self.assertEqual(json.loads(self.output(*clipped, "--json")),
                         verify_optimization([case("a", 0)], [case("a", 2)], RATES, "context"))
        self.assertIn("业务回退", self.output(*clipped))
        self.assertIn("$0.000036", self.output(*clipped))
        save(self.rates, [])
        self.assertIn("总费用 未知", self.output(*args))

    def test_manifest_and_unselected_alternatives_are_validated(self):
        a, b = self.manifest
        for invalid in ([], [a] * 501, [a, a], [None], [dict(a, extra="PRIVATE")],
                        [dict(a, caseId=self.ids[0])], [dict(a, caseId="sk-PRIVATE")],
                        [dict(a, caseId="12345678-1234-1234-1234-123456789abc")],
                        [dict(a, clipped=None)], [dict(a, clipped=self.ids[-1])],
                        [dict(a, clipped="a"*32)], [a, dict(b, baseline=a["clipped"])]):
            save(self.cases, invalid)
            self.reject(*self.args)
        save(self.cases, [b])
        self.reject(*self.args, "--candidate", "clipped")

    def test_private_bounded_inputs_and_unique_keys(self):
        for path in [*self.logs, self.cases, self.rates]:
            path.chmod(0o644)
            self.reject(*self.args)
            path.chmod(0o600)
            link = path.with_suffix(".link")
            link.symlink_to(path)
            self.reject(*(link if p == path else p for p in self.args))
            path.with_suffix(".hard").hardlink_to(path)
            self.reject(*self.args)
            path.with_suffix(".hard").unlink()
        for path, value, key in ((self.cases, self.manifest, "caseId"), (self.rates, RATES, "provider")):
            path.write_text(json.dumps(value).replace(f'"{key}"', f'"{key}":"PRIVATE","{key}"', 1))
            self.reject(*self.args)
            path.write_text(" " * 1048576 + json.dumps(value))
            self.reject(*self.args)
            save(path, value)
        save(self.rates, [dict(RATES[0], extra="PRIVATE")])
        self.reject(*self.args)

    def test_invalid_flags_and_incomplete_journals(self):
        self.reject(*self.args[:-2])
        for extra in (["--json", "--json"], ["--goal", "cost", "--goal", "context"],
                      ["--goal", "PRIVATE"], ["--candidate", "PRIVATE"], ["--PRIVATE"],
                      [self.logs[0]] * 15, [self.logs[0]], [self.cases.with_name("PRIVATE")]):
            self.reject(*self.args, *extra)
        with self.logs[0].open("ab") as log:
            log.write(b"PRIVATE")
        self.reject(*self.args)

    def test_replayed_request_in_unrelated_record_is_rejected(self):
        for i in (7, 8):
            row = record(i)
            row["run"]["spans"][1]["requestId"] = "12345678-1234-1234-1234-123456789abc"
            Journal(self.logs[i % 2]).append(row)
        self.reject(*self.args)
