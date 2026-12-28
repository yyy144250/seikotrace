import json
import unittest
from pathlib import Path

from seikotrace import parse_context_record

ROOT = Path(__file__).resolve().parents[2] / "contracts"


def fixture():
    return json.loads((ROOT / "context-v1.json").read_text("utf-8"))


class SharedContract(unittest.TestCase):
    def test_round_trip(self):
        self.assertEqual(parse_context_record(fixture()), fixture())

    def test_common_rejections(self):
        for path, replacement in json.loads((ROOT / "invalid-v1.json").read_text("utf-8")):
            with self.subTest(path=path):
                source = cur = fixture()
                for key in path[:-1]:
                    cur = cur[key]
                cur[path[-1]] = replacement
                with self.assertRaises(ValueError):
                    parse_context_record(source)
