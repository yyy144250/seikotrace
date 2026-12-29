import json
import os
import tempfile
import traceback
import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

from seikotrace import BatchExporter, Journal, JournalError, RetryableExportError
from seikotrace.postgres import PostgresError, PostgresStore
from test_analysis import record
from test_postgres import STORE


@unittest.skipUnless(os.name == "posix", "requires POSIX file protections")
class RecoveryTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name, "PRIVATE.jsonl")
        self.journal = Journal(self.path)
        self.connect = MagicMock()
        db = self.connect.return_value.__enter__.return_value
        self.cursor = db.cursor.return_value.__enter__.return_value
        self.store = PostgresStore(self.connect, **STORE)

    def test_archive_only_after_exhaustion_then_replay_without_deleting(self):
        self.cursor.execute.side_effect = ConnectionResetError("PRIVATE")
        exporter = BatchExporter(self.store.append_many, fallback=self.journal,
                                 interval_ms=60000, retry_ms=1, max_retries=1)
        self.addCleanup(exporter.close)
        rows = [record(), record(2)]
        for row in rows:
            self.assertTrue(exporter.submit(row))
        self.assertTrue(exporter.close())
        self.assertEqual(self.connect.call_count, 2)
        stats = exporter.stats()
        self.assertEqual(stats["archived"], 2)
        self.assertEqual(stats["delivered"], 0)
        self.assertEqual(stats["failed"], 0)
        self.assertEqual(stats["pending"], 0)
        self.assertEqual(list(self.journal.read()), rows)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        before = self.path.read_bytes()
        self.cursor.execute.side_effect = None
        self.cursor.fetchone.side_effect = [(2,), (0,)]
        self.assertEqual(self.store.replay(self.journal), dict(records=2, inserted=2))
        self.assertEqual(self.store.replay(self.journal), dict(records=2, inserted=0))
        self.assertEqual(self.path.read_bytes(), before)

    def test_permanent_errors_and_rejections_do_not_write(self):
        with self.assertRaises(TypeError):
            BatchExporter(self.store.append_many, fallback=self.path)
        with self.assertRaises(TypeError):
            self.store.replay(self.path)
        self.assertEqual(self.store.replay(self.journal), dict(records=0, inserted=0))
        exporter = BatchExporter(self.store.append_many, fallback=self.journal,
                                 max_records=1, interval_ms=60000)
        self.addCleanup(exporter.close)
        wrong = record()
        wrong["run"]["environment"] = "other"
        self.assertTrue(exporter.submit(wrong))
        self.assertFalse(exporter.submit(record()))
        self.assertFalse(exporter.submit({"prompt": "PRIVATE"}))
        self.assertTrue(exporter.close())
        self.assertEqual(exporter.stats()["failed"], 1)
        self.assertEqual(exporter.stats()["archived"], 0)
        self.connect.assert_not_called()
        self.assertFalse(self.path.exists())

    def test_full_journal_counts_individual_failures_and_continues(self):
        def fail(rows):
            rows[0]["run"]["name"] = "changed"
            raise RetryableExportError("PRIVATE")

        limit = len(json.dumps(record(), separators=(",", ":")).encode()) + 1
        sink = Mock(side_effect=fail)
        exporter = BatchExporter(sink, fallback=Journal(self.path, max_bytes=limit),
                                 interval_ms=60000, max_retries=0)
        self.addCleanup(exporter.close)
        self.assertTrue(exporter.submit(record()))
        self.assertTrue(exporter.submit(record(2)))
        self.assertTrue(exporter.flush())
        self.assertEqual(list(self.journal.read()), [record()])
        sink.side_effect = None
        sink.return_value = 1
        self.assertTrue(exporter.submit(record(3)))
        self.assertTrue(exporter.close())
        stats = exporter.stats()
        self.assertEqual((stats["accepted"], stats["delivered"], stats["archived"],
                          stats["failed"], stats["pending"]), (3, 1, 1, 1, 0))
        self.assertNotIn("PRIVATE", str(stats))

    def test_replay_honors_byte_and_row_limits(self):
        for index in range(1, 258):
            self.journal.append(record(index))
        self.cursor.fetchone.side_effect = [(256,), (1,)]
        self.assertEqual(self.store.replay(self.journal), dict(records=257, inserted=257))
        payloads = [json.loads(call.args[1][1]) for call in self.cursor.execute.call_args_list]
        self.assertEqual(list(map(len, payloads)), [256, 1])
        self.assertEqual(payloads[1], [record(257)])
        other = Journal(self.path.with_suffix(".small"))
        other.append(record())
        other.append(record(2))
        limit = len(json.dumps([record(), record(2)], separators=(",", ":")).encode()) - 1
        self.cursor.fetchone.side_effect = [(0,), (0,)]
        with patch("seikotrace.postgres._MAX_BATCH_BYTES", limit):
            self.assertEqual(self.store.replay(other), dict(records=2, inserted=0))
        self.assertEqual(self.connect.call_count, 4)

    def test_replay_stops_on_corrupt_tail_or_scope_mismatch(self):
        wrong = record()
        wrong["run"]["name"] = "elsewhere"
        self.journal.append(wrong)
        with self.assertRaises(PostgresError):
            self.store.replay(self.journal)
        self.path.write_bytes(b"PRIVATE")
        try:
            self.store.replay(self.journal)
        except JournalError:
            self.assertNotIn("PRIVATE", traceback.format_exc())
        else:
            self.fail("corrupt journal accepted")
        self.assertEqual(self.path.read_bytes(), b"PRIVATE")
        self.connect.assert_not_called()
