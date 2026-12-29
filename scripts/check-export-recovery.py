"""Exercise export failures on a disposable local PostgreSQL database."""
import json
import multiprocessing
import unittest
from contextlib import ExitStack, contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from uuid import UUID

import psycopg

from pg_scratch import database
from seikotrace import BatchExporter, Journal
from seikotrace.postgres import PostgresStore

SCOPE = dict(tenant="local", app="chat", environment="test", name="answer")


def connect(name):
    return psycopg.connect(dbname=name, connect_timeout=3,
                           options="-c lock_timeout=100 -c statement_timeout=3000")


def record(i):
    span = dict(kind="model", name="call", provider="demo", model="mini", id=f"{i:016x}",
                requestId=str(UUID(int=i)), startMs=0, durationMs=1, status="ok",
                usage=dict(input=i + 10, cached=2, output=3))
    run = dict(version=1, traceId=f"{i:032x}", startedAt=i, durationMs=1, status="ok",
               app="chat", environment="test", name="answer", spans=[span])
    return dict(version=1, run=run, flow=dict(version=1, events=[], sources=[], dropped=0))


def recover(name, path):
    # Spawn a fresh interpreter with no shared exporter, file or connection.
    store = PostgresStore(lambda: connect(name), **SCOPE)
    journal = Journal(path)
    for expected in (2, 0):
        if store.replay(journal) != dict(records=2, inserted=expected):
            raise AssertionError("Unexpected replay acknowledgement")


class ExportRecovery(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.name = self.stack.enter_context(database())
        self.db = self.stack.enter_context(connect(self.name))

    def exporter(self, factory, **options):
        store = PostgresStore(factory, **SCOPE)
        exporter = BatchExporter(store.append_many, retry_ms=5, interval_ms=60000,
                                 max_retries=1, **options)
        self.stack.callback(exporter.close)
        return exporter

    def check_rows(self, ids):
        runs = self.db.execute("SELECT trace_id FROM seikotrace.runs ORDER BY trace_id")
        self.assertEqual(runs.fetchall(), [(f"{i:032x}",) for i in ids])
        links = self.db.execute("SELECT trace_id, request_id FROM seikotrace.requests ORDER BY trace_id")
        self.assertEqual(links.fetchall(), [(f"{i:032x}", UUID(int=i)) for i in ids])
        totals = self.db.execute("""
            SELECT kind, n, ok, input_tokens, cached, output_tokens, reports
            FROM seikotrace.rollups ORDER BY kind
        """)
        n = len(ids)
        self.assertEqual(totals.fetchall(), [
            ("known", n, 0, 10 * n + sum(ids), 2 * n, 3 * n, n),
            ("run", n, n, 0, 0, 0, 0),
        ])

    def test_lock_timeout_and_queue_capacity(self):
        blocked, resume = Event(), Event()
        states = []

        @contextmanager
        def writer():
            try:
                with connect(self.name) as db:
                    yield db
            except psycopg.errors.LockNotAvailable as error:
                states.append(error.sqlstate)
                blocked.set()
                resume.wait(5)  # keep the failed batch in flight until the lock is released
                raise

        self.db.execute("LOCK TABLE seikotrace.runs IN ACCESS EXCLUSIVE MODE")
        exporter = self.exporter(writer, batch_size=1, max_records=3)
        self.stack.callback(resume.set)
        self.assertTrue(exporter.submit(record(1)))
        self.assertTrue(blocked.wait(5))
        accepted = [i for i in range(2, 11) if exporter.submit(record(i))]
        self.assertEqual(accepted, [2, 3])
        stats = exporter.stats()
        size = sum(len(json.dumps(record(i), separators=(",", ":")).encode()) for i in (1, 2, 3))
        self.assertEqual((stats["pending"], stats["pending_bytes"], stats["in_flight"]), (3, size, 1))
        self.assertEqual(stats["overflow"], 7)
        self.db.rollback()
        resume.set()
        self.assertTrue(exporter.close())
        self.assertEqual(states, ["55P03"])
        self.assertEqual(exporter.stats()["retries"], 1)
        self.assertEqual(exporter.stats()["delivered"], 3)
        self.check_rows([1, 2, 3])

    def test_lost_ack_after_real_commit(self):
        commits = []

        @contextmanager
        def writer():
            with connect(self.name) as db:
                yield db
            commits.append(True)
            if len(commits) == 1:
                raise ConnectionResetError("simulated lost acknowledgement")

        exporter = self.exporter(writer)
        for i in (4, 5):
            self.assertTrue(exporter.submit(record(i)))
        self.assertTrue(exporter.close())
        self.assertEqual(len(commits), 2)
        self.assertEqual(exporter.stats()["retries"], 1)
        self.assertEqual(exporter.stats()["delivered"], 2)
        self.check_rows([4, 5])

    def test_missing_socket_archives_without_guessing_at_authentication(self):
        # psycopg reports a bad connection without a SQLSTATE here. It can also do
        # this on permanent failures, so keep the data without retrying blindly.
        path = Path(self.stack.enter_context(TemporaryDirectory()))
        fallback = Journal(path / "pending.jsonl")
        exporter = self.exporter(lambda: psycopg.connect(host=str(path), dbname=self.name,
                                                        connect_timeout=2), fallback=fallback)
        self.assertTrue(exporter.submit(record(8)))
        self.assertTrue(exporter.close())
        self.assertEqual(exporter.stats()["retries"], 0)
        self.assertEqual(exporter.stats()["archived"], 1)
        store = PostgresStore(lambda: connect(self.name), **SCOPE)
        self.assertEqual(store.replay(fallback), dict(records=1, inserted=1))
        self.check_rows([8])

    def test_persistent_lock_then_restart(self):
        path = Path(self.stack.enter_context(TemporaryDirectory()), "recovery.jsonl")
        self.db.execute("LOCK TABLE seikotrace.runs IN ACCESS EXCLUSIVE MODE")
        exporter = self.exporter(lambda: connect(self.name), fallback=Journal(path))
        for i in (6, 7):
            self.assertTrue(exporter.submit(record(i)))
        self.assertTrue(exporter.close())
        self.db.rollback()
        stats = exporter.stats()
        self.assertEqual((stats["retries"], stats["archived"], stats["delivered"]), (1, 2, 0))
        self.assertEqual(self.db.execute("SELECT count(*) FROM seikotrace.runs").fetchone(), (0,))
        self.assertEqual(list(Journal(path).read()), [record(6), record(7)])
        before = path.read_bytes()
        child = multiprocessing.get_context("spawn").Process(target=recover, args=(self.name, path))
        child.start()
        child.join(12)
        if child.is_alive():
            child.kill()
            child.join(3)
            self.fail("Replay process timed out")
        self.assertEqual(child.exitcode, 0)
        self.assertEqual(path.read_bytes(), before)
        self.check_rows([6, 7])


if __name__ == "__main__":
    unittest.main(verbosity=2)
