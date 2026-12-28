"""Exercise storage on a real, private PostgreSQL instance, never on a user's schema."""
import unittest
from contextlib import ExitStack
from concurrent.futures import ThreadPoolExecutor

import psycopg
from psycopg.types.json import Jsonb
from pg_scratch import database


def sample(i, start=0, status="ok", spans=None):
    return {"version": 1,
            "run": {"version": 1, "traceId": f"{i:032x}", "startedAt": start, "durationMs": 1,
                    "status": status, "app": "chat", "environment": "test", "name": "answer",
                    "spans": spans or []},
            "flow": {"version": 1, "events": [], "sources": [], "dropped": 0}}


def ingest(db, batch, tenant="a"):
    with psycopg.connect(dbname=db) as conn:
        return conn.execute("SELECT seikotrace.ingest(%s, %s)", (tenant, Jsonb(batch))).fetchone()[0]


class Storage(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.db = stack.enter_context(database())
        self.conn = stack.enter_context(psycopg.connect(dbname=self.db, autocommit=True))

    def test_retry_and_atomic_conflict(self):
        self.assertEqual(ingest(self.db, [sample(1)] * 2), 1)
        with self.assertRaises(psycopg.Error):
            ingest(self.db, [sample(2), sample(1, 99)])
        self.assertEqual(ingest(self.db, [sample(1)], "b"), 1)
        self.assertEqual(ingest(self.db, [sample(1), sample(2)]), 1)
        self.assertEqual(self.conn.execute("SELECT count(*) FROM seikotrace.runs").fetchone(), (3,))

    def test_claim_request_id_once(self):
        spans = [{"kind": "model", "provider": "x", "model": "mini", "name": "call", "status": "ok",
                  "startMs": 0, "durationMs": 1, "id": "1"*16, "requestId": "f918354a-b3b5-4750-acee-5f9a4b006ef2"}]
        ingest(self.db, [sample(1, spans=spans)])
        with self.assertRaises(psycopg.errors.UniqueViolation):
            ingest(self.db, [sample(2, spans=spans)])
        self.assertEqual(ingest(self.db, [sample(2, spans=spans)], "b"), 1)

    def test_concurrent_retries(self):
        with ThreadPoolExecutor(max_workers=5) as pool:
            counts = pool.map(lambda _: ingest(self.db, [sample(3), sample(4)]), range(10))
            self.assertEqual(sum(counts), 2)

        self.assertEqual(self.conn.execute("SELECT sum(n) FROM seikotrace.rollups").fetchone(), (2,))

    def test_late_runs_and_mixed_usage(self):
        spans = [dict(kind="model", provider="p", model="m", status="ok", name="call",
                      id=f"{i:016x}", startMs=0, durationMs=1) for i in range(1, 5)]
        spans[0]["usage"] = dict(input=13, output=2, cached=5)
        spans[1]["usage"] = dict(input=4, output=1)
        spans[2]["usage"] = dict(input=0, output=0)
        row = sample(11, 299999, "error", spans)
        row["run"]["dropped"] = 3
        ingest(self.db, [sample(10, 300000)])
        ingest(self.db, [row, sample(12, 1, "canceled")])
        self.assertEqual(ingest(self.db, [row]), 0)
        rows = self.conn.execute("""
            SELECT slot, kind, n, errors, canceled, dropped, input_tokens, cached, reports
            FROM seikotrace.rollups ORDER BY slot, kind
        """).fetchall()
        self.assertEqual(rows, [
            (0, "known", 2, 0, 0, 0, 13, 5, 1),
            (0, "missing", 1, 0, 0, 0, 0, 0, 0),
            (0, "run", 2, 1, 1, 3, 0, 0, 0),
            (0, "unsplit", 1, 0, 0, 0, 4, 0, 0),
            (300000, "run", 1, 0, 0, 0, 0, 0, 0),
        ])


if __name__ == "__main__":
    unittest.main()
