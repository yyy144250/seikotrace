import json
import socket
import unittest
from unittest.mock import MagicMock, patch

from seikotrace import BatchExporter, RetryableExportError, create_tracer
from seikotrace.postgres import PostgresError, PostgresStore
from test_analysis import RATES, record


SCOPE = dict(app="demo", environment="test", name="inspect")
STORE = dict(tenant="tenant42", **SCOPE)
BOUNDS = dict(start_ms=10, end_ms=600_045, step_ms=300_000)


def bucket(start=10, end=300_000, **changes):
    row = {"from": start, "until": end, "runs": 1, "ok": 1, "error": 0, "canceled": 0,
           "unknown": 0, "modelCalls": 2, "metered": 1, "input": 15, "cached": 2,
           "cacheReports": 1, "output": 3, "priced": 1, "costUsd": 0.000042, "dropped": 0}
    return {**row, **changes}


class PostgresTests(unittest.TestCase):
    def setUp(self):
        self.connect = MagicMock()
        self.db = self.connect.return_value.__enter__.return_value
        self.cursor = self.db.cursor.return_value.__enter__.return_value
        self.store = PostgresStore(self.connect, **STORE)

    def test_validation_before_opening(self):
        for key in STORE:
            with self.assertRaises(PostgresError):
                PostgresStore(self.connect, **{**STORE, key: "sk-PRIVATE"})
        for key in SCOPE:
            bad = record()
            bad["run"][key] = "other"
            with self.assertRaises(PostgresError):
                self.store.append_many([record(2), bad])
        for rows in ([dict(record(), prompt="PRIVATE")], [record()] * 257, {}, "PRIVATE"):
            with self.assertRaises(PostgresError):
                self.store.append_many(rows)
        with patch("seikotrace.postgres._MAX_BYTES", 1), self.assertRaises(PostgresError):
            self.store.append(record())
        batch = json.dumps([record(), record(2)], separators=(",", ":")).encode()
        with patch("seikotrace.postgres._MAX_BATCH_BYTES", len(batch) - 1), self.assertRaises(PostgresError):
            self.store.append_many([record(), record(2)])
        self.assertEqual(self.store.append_many([]), 0)
        self.connect.assert_not_called()

    def test_batch_and_runtime_hook(self):
        self.cursor.fetchone.return_value = (2,)
        self.assertEqual(self.store.append_many(record(i) for i in (1, 2)), 2)
        sql, (tenant, payload) = self.cursor.execute.call_args.args
        self.assertIn("seikotrace.ingest", sql)
        self.assertNotIn(tenant, sql)
        self.assertEqual(tenant, STORE["tenant"])
        self.assertEqual(json.loads(payload), [record(), record(2)])
        self.cursor.fetchone.return_value = (0,)
        self.assertEqual(self.store.append(record()), 0)
        tracer = create_tracer(app="demo", environment="test", on_run_end=self.store.append)
        self.cursor.fetchone.return_value = (1,)
        with tracer.run("inspect") as run:
            run.set_status("ok")
        self.assertEqual(json.loads(self.cursor.execute.call_args.args[1][1]), [run.record])
        self.assertEqual(tracer.lost, 0)
        self.cursor.execute.side_effect = RuntimeError("PRIVATE")
        with tracer.run("inspect"):
            pass
        self.assertEqual(tracer.lost, 1)

    def test_only_explicit_transient_ingest_errors_are_retryable(self):
        def driver_error(state):
            error = RuntimeError("PRIVATE")
            error.sqlstate = state
            return error

        class BadDriverError(Exception):
            @property
            def sqlstate(self):
                raise ValueError("PRIVATE")

        retryable = [driver_error(state) for state in ("08006", "40001", "40P01", "57P03", "55P03")]
        retryable += [RetryableExportError("PRIVATE"), ConnectionResetError(), ConnectionRefusedError(), BrokenPipeError(),
                      TimeoutError(), socket.gaierror(socket.EAI_AGAIN, "PRIVATE")]
        permanent = [driver_error(state) for state in ("23505", "P0001", "57014", "28P01", None, [])]
        permanent += [RuntimeError("40001"), BadDriverError(), socket.gaierror(socket.EAI_NONAME, "PRIVATE")]
        for error in retryable + permanent:
            self.cursor.execute.side_effect = error
            with self.assertRaises(PostgresError) as caught:
                self.store.append(record())
            self.assertEqual(isinstance(caught.exception, RetryableExportError), error in retryable)
            self.assertEqual(str(caught.exception), "PostgreSQL ingest failed")
        self.cursor.execute.side_effect = driver_error("08006")
        with self.assertRaises(PostgresError) as caught:
            self.store.summary(**BOUNDS)
        self.assertNotIsInstance(caught.exception, RetryableExportError)

    def test_unknown_commit_outcome_replays_whole_batch(self):
        # The server has committed but the client lost the acknowledgement.
        self.db.transaction.return_value.__exit__.side_effect = [ConnectionResetError(), False]
        self.cursor.fetchone.side_effect = [(2,), (0,)]
        exporter = BatchExporter(self.store.append_many, interval_ms=60000, retry_ms=1)
        self.addCleanup(exporter.close)
        self.assertTrue(exporter.submit(record()))
        self.assertTrue(exporter.submit(record(2)))
        self.assertTrue(exporter.close())
        first, replay = self.cursor.execute.call_args_list
        self.assertEqual(first, replay)
        self.assertEqual(self.connect.call_count, 2)
        self.assertEqual(exporter.stats()["delivered"], 2)
        self.assertEqual(exporter.stats()["retries"], 1)
        self.assertEqual(exporter.stats()["failed"], 0)

    def test_permanent_driver_failure_does_not_block_business_or_retry(self):
        self.cursor.execute.side_effect = RuntimeError("PRIVATE")
        exporter = BatchExporter(self.store.append_many, retry_ms=1)
        self.addCleanup(exporter.close)
        tracer = create_tracer(app="demo", environment="test", on_run_end=exporter.on_run_end)
        with self.assertRaisesRegex(RuntimeError, "business"):
            with tracer.run("inspect"):
                raise RuntimeError("business")
        self.assertTrue(exporter.close())
        self.assertEqual(self.connect.call_count, 1)
        self.assertEqual(exporter.stats()["failed"], 1)
        self.assertEqual(exporter.stats()["retries"], 0)
        self.assertEqual(tracer.lost, 0)

    def test_read_and_early_close(self):
        sample = record()
        self.cursor.__iter__.return_value = [(sample,), (record(2),)]
        rows = self.store.read(start_ms=10, end_ms=11, limit=2)
        first = next(rows)
        self.assertEqual(first, sample)
        self.assertIsNot(first["run"], sample["run"])
        self.assertTrue(self.db.cursor.call_args.kwargs["name"])
        self.assertLessEqual(self.cursor.itersize, 10)
        sql, params = self.cursor.execute.call_args.args
        self.assertIn("ORDER BY started_ms, trace_id LIMIT %s", sql)
        self.assertEqual(params, (*STORE.values(), 10, 11, 2))
        self.connect.return_value.__exit__.assert_not_called()
        rows.close()
        self.db.cursor.return_value.__exit__.assert_called_once()
        self.db.transaction.return_value.__exit__.assert_called_once()
        self.connect.return_value.__exit__.assert_called_once()

    def test_read_checks_records_again(self):
        for changes in (dict(startedAt=9), dict(startedAt=11), dict(name="other"), dict(prompt="PRIVATE")):
            sample = record()
            sample["run"].update(changes)
            self.cursor.__iter__.return_value = [(sample,)]
            with self.assertRaises(PostgresError):
                list(self.store.read(start_ms=10, end_ms=11, limit=10_001))

    def test_invalid_bounds_and_prices_do_not_query(self):
        for start, end, limit in ((-1, 5, 1), (0, 2**53, 1), (3, 3, 1), (0, 3, 10_002), (0, True, 1)):
            with self.assertRaises(PostgresError):
                list(self.store.read(start_ms=start, end_ms=end, limit=limit))
        for options in (dict(step_ms=0), dict(step_ms=300_001), dict(end_ms=300_000_001),
                        dict(start_ms=True), dict(rates=RATES * 2),
                        dict(rates=[dict(RATES[0], key="PRIVATE")]), dict(rates=[dict(RATES[0], input=-1)])):
            with self.assertRaises(PostgresError):
                self.store.summary(**{**BOUNDS, **options})
        self.connect.assert_not_called()

    def test_summary_sparse_clipped_and_bound(self):
        rows = [bucket(), bucket(600_000, 600_045, priced=0, costUsd=None, dropped=1)]
        self.cursor.__iter__.return_value = [(row,) for row in rows]
        value = self.store.summary(**BOUNDS, rates=RATES)
        self.assertEqual(value, dict(scope=SCOPE, buckets=rows))
        self.assertIsNot(value["buckets"][0], rows[0])
        sql, params = self.cursor.execute.call_args.args
        self.assertIn("seikotrace.summary", sql)
        self.assertNotIn("seikotrace.runs", sql)
        self.assertEqual(params[:-1], (*STORE.values(), *BOUNDS.values()))
        self.assertEqual(json.loads(params[-1]), RATES)
        self.cursor.__iter__.return_value = []
        self.assertEqual(self.store.summary(**BOUNDS), dict(scope=SCOPE, buckets=[]))

    def test_summary_rejects_invalid_buckets(self):
        for changes in (dict(runs=0), dict(ok=0), dict(input=2**53), dict(input=True), dict(cached=16),
                        dict(cacheReports=2), dict(modelCalls=0), dict(priced=2), dict(priced=0),
                        dict(costUsd=None), dict(costUsd=-1), dict(costUsd=float("inf")), dict(extra="PRIVATE")):
            self.cursor.__iter__.return_value = [(bucket(**changes),)]
            with self.assertRaises(PostgresError):
                self.store.summary(**BOUNDS)
        for rows in ([bucket(9)], [bucket(10, 300_001)], [bucket(12)], [bucket(600_000, 900_000)],
                     [bucket(), bucket()], [bucket(300_000, 600_000), bucket()]):
            self.cursor.__iter__.return_value = [(row,) for row in rows]
            with self.assertRaises(PostgresError):
                self.store.summary(**BOUNDS)

    def test_driver_failure_redacted(self):
        self.cursor.execute.side_effect = RuntimeError("PRIVATE SQL")
        for operation in (lambda: self.store.append(record()), lambda: self.store.summary(**BOUNDS),
                          lambda: list(self.store.read(start_ms=0, end_ms=1, limit=1))):
            with self.assertRaises(PostgresError) as caught:
                operation()
            self.assertNotIn("PRIVATE", str(caught.exception))
            self.assertTrue(caught.exception.__suppress_context__)
