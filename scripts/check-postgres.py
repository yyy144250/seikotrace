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


if __name__ == "__main__":
    unittest.main()
