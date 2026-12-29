import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from seikotrace import Journal, check_regression, locate_code
from seikotrace.__main__ import main
from test_analysis import RATES, record
from test_locations import TOOL, manifest
from test_regression import POLICY
from test_verify_cli import save


@unittest.skipUnless(os.name == "posix", "private journals require POSIX")
class CheckCLI(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory(prefix="private-")
        self.addCleanup(work.cleanup)
        root = Path(work.name)
        self.cases, self.rates, self.policy, self.code = (root / p for p in ("cases", "rates", "policy", "code"))
        self.left, self.right = root / "left", root / "right"
        self.a, self.b, self.c = record(), record(2, tokens=10), record(3, status="error")
        Journal(self.left).append(self.a)
        Journal(self.right).append(self.c)
        Journal(self.right).append(self.b)
        save(self.cases, [dict(caseId="example", baseline=self.a["run"]["traceId"],
                               optimized=self.b["run"]["traceId"], clipped=self.c["run"]["traceId"])])
        save(self.rates, RATES)
        save(self.policy, POLICY)
        save(self.code, manifest(self.b))
        self.args = [self.left, "--rates", self.rates, self.right, "--cases", self.cases, "--policy", self.policy]

    def cli(self, expected, *extra):
        proc = subprocess.run([sys.executable, "-m", "seikotrace", "check", *self.args, *extra],
                              capture_output=True, text=True)
        self.assertEqual(proc.returncode, expected, proc.stderr)
        self.assertNotRegex(proc.stdout + proc.stderr, r"private-|PRIVATE|traceId|requestId|[a-f0-9]{32}")
        self.assertEqual(proc.stdout if expected == 2 else proc.stderr, "")
        return proc.stdout

    def reject(self, *args):
        with redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()) as out:
            with self.assertRaises(SystemExit) as caught:
                main(["check", *map(str, args)])
        self.assertEqual(caught.exception.code, 2)
        self.assertEqual(out.getvalue(), "")
        self.assertNotRegex(err.getvalue(), r"private-|PRIVATE|[a-f0-9]{32}")

    def test_module_exit_codes_and_text(self):
        output = self.cli(0, "--code", self.code)
        for line in ("成本检查通过", "业务成功 1/1 → 1/1", "总费用 $0.000216 → $0.000056",
                     "每次成功成本 $0.000216 → $0.000056", "代码版本 workspace，匹配 2 项，未定位 0 项",
                     "field search.rows  src/lookup.py:32  Tools.search"):
            self.assertIn(line, output)
        clipped = self.cli(1, "--candidate", "clipped")
        self.assertIn("发现回退", clipped)
        self.assertIn("业务回退 example\n需核对 no_success", clipped)
        self.cli(2, "--candidate", "PRIVATE")
        save(self.policy, dict(POLICY, minPairs=2))
        blocked = self.cli(3)
        self.assertIn("证据不足", blocked)
        self.assertIn("需核对 min_pairs", blocked)

    def test_json_is_the_sdk_report_with_candidate_only_locations(self):
        before = [dict(caseId="example", record=self.a)]
        after = [dict(caseId="example", record=self.b)]
        self.assertEqual(json.loads(self.cli(0, "--json")), check_regression(before, after, RATES, POLICY))
        extra = ["--candidate", "clipped", "--code", self.code, "--json"]
        self.reject(*self.args, *extra)
        save(self.code, manifest(self.c))
        expected = check_regression(before, [dict(caseId="example", record=self.c)], RATES, POLICY)
        expected["code"] = locate_code([self.c], manifest(self.c))
        self.assertEqual(json.loads(self.cli(1, *extra)), expected)

    def test_text_limits_locations_without_truncating_json(self):
        data = manifest(self.b)
        for i in range(4):
            step = dict(kind="step", name=f"step{i}")
            self.b["run"]["spans"].append(dict(step, id=f"{i+1:016x}", status="ok", startMs=0, durationMs=1))
            data["entries"].append(dict(TOOL, **step))
        save(self.code, data)
        self.right.write_text(json.dumps(self.b) + "\n" + json.dumps(self.c) + "\n")
        args = ["--code", self.code]
        output = self.cli(0, *args)
        self.assertIn("匹配 6 项", output)
        self.assertEqual(output.count("src/lookup.py:"), 5)
        self.assertEqual(len(json.loads(self.cli(0, *args, "--json"))["code"]["locations"]), 6)

    def test_reject_unsafe_or_wrapped_files_and_duplicate_keys(self):
        args = [*self.args, "--code", self.code]
        for path, key in ((self.policy, "version"), (self.code, "line"), (self.cases, "caseId"),
                          (self.rates, "provider"), (self.left, "version"), (self.right, "version")):
            path.chmod(0o644)
            self.reject(*args)
            path.chmod(0o600)
            link = path.with_suffix(".link")
            link.symlink_to(path)
            self.reject(*(link if p == path else p for p in args))
            raw = path.read_text()
            alias = f'"\\u{ord(key[0]):04x}{key[1:]}"'
            path.write_text(raw.replace(f'"{key}":', f'{alias}:"PRIVATE","{key}":', 1))
            self.reject(*args)
            save(path, raw)
            self.reject(*args)
            path.write_text(raw)

    def test_raw_numbers_must_survive_parsing(self):
        args = [*self.args, "--code", self.code]
        for path, old, bad in ((self.policy, '"maxCostBps": 0', '"maxCostBps": -1e-400'),
                               (self.code, '"line": 18', '"line": 18.0000000000000001'),
                               (self.rates, '"input": 2', '"input": 1e-400'),
                               (self.right, '"input":10', '"input":10.0000000000000001')):
            raw = path.read_text()
            self.assertIn(old, raw)
            path.write_text(raw.replace(old, bad))
            self.reject(*args)
            path.write_text(raw)
        self.rates.write_text(json.dumps(RATES).replace(": 2", ": 2.0000010"))
        self.policy.write_text('{"version":1e0,"minPairs":1.00,"maxCostBps":0.0}')
        self.cli(0)

    def test_flags_and_invalid_alternatives(self):
        self.reject(*self.args[:-2])
        for extra in (["--code"], ["--policy", "PRIVATE"], ["--code", self.code, "--code", "PRIVATE"],
                      ["--goal", "cost"], ["--json", "--json"], ["--PRIVATE"], [self.left]):
            self.reject(*self.args, *extra)
        cases = json.loads(self.cases.read_text())
        cases[0]["clipped"] = "a"*32
        save(self.cases, cases)
        self.reject(*self.args)
