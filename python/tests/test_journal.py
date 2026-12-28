import json
import os
import tempfile
import traceback
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from seikotrace import create_tracer
from seikotrace.journal import Journal, JournalError


def sample(name="样本"):
    with create_tracer(app="demo").run(name) as run:
        with run.model("chat", provider="demo", model="mini") as model:
            model.set_usage(input=2, output=1, private="PRIVATE-data")
        run.set_status("ok")
    return run.record


@unittest.skipUnless(os.name == "posix", "requires POSIX file protections")
class TestJournal(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name, "PRIVATE-journal.jsonl")
        self.journal = Journal(self.path)
        self.record = sample()
        self.line = json.dumps(self.record, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"

    def test_reopen_and_sink(self):
        self.assertEqual(list(self.journal.read()), [])
        self.assertFalse(self.path.exists())
        self.journal.append(self.record)
        tracer = create_tracer(app="demo", on_run_end=self.journal.append)
        with tracer.run("业务") as run:
            run.set_status("ok")
        self.assertEqual(tracer.lost, 0)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        raw = self.path.read_bytes()
        self.assertTrue(raw.startswith(self.line))
        self.assertTrue(raw.endswith(b"\n"))
        self.assertNotIn(b"PRIVATE", raw)
        self.assertEqual(list(Journal(str(self.path)).read()), [self.record, run.record])

    def test_no_output_on_invalid_record_or_path(self):
        for path in ("", None, "PRIVATE\0path", b"PRIVATE"):
            with self.assertRaisesRegex(JournalError, "^Invalid journal path$"):
                Journal(path)
        with self.assertRaisesRegex(JournalError, "^Invalid journal record$"):
            self.journal.append(dict(self.record, content="PRIVATE"))
        self.assertFalse(self.path.exists())
        missing = Journal(self.path / "missing")
        with self.assertRaisesRegex(JournalError, "^Cannot open journal$"):
            missing.append(self.record)

    def test_limits_and_tracer_loss(self):
        for size in (0, -1, True, 1.5, 2**53):
            with self.assertRaises(JournalError):
                Journal(self.path, max_bytes=size)
        exact = Journal(self.path, max_bytes=len(self.line))
        smaller = Journal(self.path, max_bytes=len(self.line) - 1)
        with self.assertRaisesRegex(JournalError, "full"):
            smaller.append(self.record)
        self.assertFalse(self.path.exists())
        exact.append(self.record)
        with self.assertRaisesRegex(JournalError, "full"):
            exact.append(self.record)
        with self.assertRaisesRegex(JournalError, "max_bytes"):
            list(smaller.read())
        tracer = create_tracer(app="demo", on_run_end=exact.append)
        with tracer.run("business") as run:
            run.set_status("ok")
        self.assertEqual(tracer.lost, 1)
        self.assertEqual(self.path.read_bytes(), self.line)

    def test_concurrent_writes_and_read_snapshot(self):
        records = [sample(str(i)) for i in range(25)]
        self.journal.append(self.record)
        self.journal.append(records[0])
        reader = self.journal.read()
        self.assertEqual(next(reader), self.record)
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(self.journal.append, records[1:]))
        self.assertEqual(list(reader), [records[0]])
        self.assertCountEqual(list(self.journal.read()), [self.record, *records])

    def test_hostile_lines(self):
        self.journal.append(self.record)
        bad_rows = [
            b"", b"PRIVATE", b"\xff", b"[" * 5000,
            b'{"run":"PRIVATE",' + self.line[1:-1],
            json.dumps(dict(self.record, secret="PRIVATE")).encode(),
        ]
        for bad in bad_rows:
            self.path.write_bytes(self.line + bad + b"\n")
            with self.assertRaisesRegex(JournalError, "^Invalid journal record at line 2$"):
                list(self.journal.read())

    def test_partial_tail_and_line_limit(self):
        self.journal.append(self.record)
        limit = 4 * 1024 * 1024
        longest = b" " * (limit - len(self.line)) + self.line
        self.path.write_bytes(longest + self.line[:-1])
        reader = self.journal.read()
        self.assertEqual(next(reader), self.record)
        with self.assertRaisesRegex(JournalError, "Incomplete journal tail at line 2"):
            next(reader)
        with self.assertRaisesRegex(JournalError, "Incomplete journal tail"):
            self.journal.append(self.record)
        self.assertEqual(self.path.stat().st_size, limit + len(self.line) - 1)
        self.path.write_bytes(b" " + longest)
        with self.assertRaisesRegex(JournalError, "too large at line 1"):
            list(self.journal.read())
        with patch("seikotrace.journal._MAX_LINE", len(self.line) - 1):
            with self.assertRaisesRegex(JournalError, "too large"):
                self.journal.append(self.record)

    def test_unsafe_files_are_unchanged(self):
        self.journal.append(self.record)

        def reject(path):
            journal = Journal(path)
            for action in (lambda: list(journal.read()), lambda: journal.append(self.record)):
                try:
                    action()
                except JournalError:
                    self.assertNotIn("PRIVATE", traceback.format_exc())
                else:
                    self.fail("unsafe journal accepted")
            self.assertEqual(self.path.read_bytes(), self.line)

        self.path.chmod(0o644)
        reject(self.path)
        self.path.chmod(0o600)
        reject(self.path.parent)
        fifo = self.path.with_suffix(".fifo")
        os.mkfifo(fifo, mode=0o600)
        reject(fifo)
        link = self.path.with_suffix(".symlink")
        link.symlink_to(self.path)
        reject(link)
        with patch("seikotrace.journal.os.getuid", return_value=-1):
            reject(self.path)
        os.link(self.path, self.path.with_suffix(".hardlink"))
        reject(self.path)
