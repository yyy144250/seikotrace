import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from seikotrace import Journal
from seikotrace.__main__ import main
from test_analysis import record, RATES


@unittest.skipUnless(os.name == "posix", "journal requires POSIX")
class OfflineCLI(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.a, self.b, self.rates = (str(root / name) for name in ("a", "b", "rates.json"))
        Journal(self.a).append(record())
        Path(self.rates).write_text(json.dumps(RATES), encoding="utf-8")

    def output(self, *args):
        with redirect_stdout(io.StringIO()) as stdout:
            main(args)
        return stdout.getvalue()

    def test_cost_requires_rates(self):
        Journal(self.b).append(record(2, size=20, tokens=10))
        self.assertIn("每次成功 未知", self.output("summary", self.a))
        self.assertIn("费用计量不完整", self.output("compare", self.a, self.b))
        self.assertIn("均下降", self.output("compare", self.a, self.b, "--rates", self.rates))
        result = json.loads(self.output("compare", self.a, self.b, "--json"))
        self.assertEqual(result["sentDeltaBytes"], -160)
        self.assertIsNone(result["costDeltaUsd"])

    def test_regression_and_bad_pair(self):
        Journal(self.b).append(record(2, size=20, tokens=10, status="error"))
        self.assertIn("业务回归", self.output("compare", self.a, self.b, "--rates", self.rates))
        Journal(self.b).append(record(3))
        with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
            main(["compare", self.a, self.b])

    def test_missing_and_invalid_are_not_zero(self):
        Path(self.rates).write_text("PRIVATE", encoding="utf-8")
        for args in (["summary", self.b], ["summary", self.a, "--rates", self.rates]):
            with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                main(args)
            self.assertNotIn(self.a, err.getvalue())
            self.assertNotIn("PRIVATE", err.getvalue())
