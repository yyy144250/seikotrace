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

    def buckets(self, start, end, rates=(), step=300000):
        return [r[0] for r in self.conn.execute("""
            SELECT bucket FROM seikotrace.summary('a','chat','test','answer',%s,%s,%s,%s)
            ORDER BY (bucket->>'from')::bigint
        """, (start, end, step, Jsonb(rates)))]

    def test_clipped_windows(self):
        runs = [sample(i+1, t, "unknown") for i, t in enumerate(
            [0, 100, 299999, 300000, 450000, 599999, 600000, 899999, 900000, 1800000])]
        ingest(self.db, runs)
        ingest(self.db, runs, "other")
        other = sample(100)
        other["run"]["name"] = "other"
        ingest(self.db, [other])
        for start, end in [(0, 1), (0, 300000), (1, 300000), (1, 299999), (1, 300001),
                           (300000, 600000), (1, 900001), (900001, 1800000), (0, 2400000)]:
            for step in (300000, 600000, 3600000):
                expected = {}
                for row in runs:
                    t = row["run"]["startedAt"]
                    if start <= t < end:
                        key = max(start, t // step * step), min(end, (t // step + 1) * step)
                        expected[key] = expected.get(key, 0) + 1
                actual = self.buckets(start, end, step=step)
                self.assertEqual([(b["from"], b["until"], b["runs"], b["unknown"]) for b in actual],
                                 [(a, b, n, n) for (a, b), n in expected.items()])
                self.assertTrue(all(b["costUsd"] is None and b["modelCalls"] == 0 for b in actual))

    def test_price_coverage_matches_run_metrics(self):
        from seikotrace.cost import summarize
        spans = [dict(kind="model", provider="p", model="m", status="ok", name="call",
                      id=f"{i:016x}", startMs=0, durationMs=1) for i in range(1, 5)]
        spans[0]["usage"] = dict(input=13, output=2, cached=5)
        spans[1]["usage"] = dict(input=4, output=1)
        spans[2]["usage"] = dict(input=0, output=0)
        rows = [sample(1, 299999, "ok", spans), sample(2, 300000, "error", spans)]
        ingest(self.db, rows)
        for rates in ([], [dict(provider="p", model="m", input=0, cached=0, output=0)],
                      [dict(provider="p", model="m", input=1.250001, cached=1, output=4)]):
            direct = summarize([r["run"] for r in rows], rates)
            for start in (0, 1):
                result, = self.buckets(start, 600000, rates, 3600000)
                self.assertEqual(result, {k: direct[k] for k in result if k not in ("from", "until")}
                                 | {"from": start, "until": 600000})


if __name__ == "__main__":
    unittest.main()
