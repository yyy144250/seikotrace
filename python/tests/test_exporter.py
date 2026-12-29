import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import Mock, patch

from seikotrace import BatchExporter, RetryableExportError, create_tracer
from test_analysis import record


def size(row):
    return len(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode())


class ExporterTests(unittest.TestCase):
    def exporter(self, sink, **options):
        exporter = BatchExporter(sink, **{"interval_ms": 60000, **options})
        self.addCleanup(exporter.close)
        return exporter

    def test_validation(self):
        async def write(rows):
            pass

        for sink in (write, 42):
            with self.assertRaises(TypeError):
                BatchExporter(sink)
        for options in (dict(interval_ms=True), dict(max_bytes=0), dict(batch_size=257),
                        dict(max_retries=11), dict(batch_bytes=2), dict(retry_ms=1.5)):
            with self.assertRaises(ValueError):
                BatchExporter(Mock(), **options)
        exporter = self.exporter(Mock())
        with self.assertRaises(ValueError):
            exporter.close(-1)
        self.assertFalse(exporter.submit(dict(record(), prompt="PRIVATE")))
        self.assertEqual(exporter.stats()["invalid"], 1)
        self.assertNotIn("PRIVATE", str(exporter.stats()))

    def test_count_timer_and_tracer_hook(self):
        for options in (dict(batch_size=2), dict(interval_ms=5)):
            with self.subTest(options=options):
                sent = Event()
                batches = []

                def send(rows):
                    batches.append(rows)
                    sent.set()

                exporter = self.exporter(send, **options)
                tracer = create_tracer(app="demo", on_run_end=exporter.on_run_end)
                with tracer.run("inspect") as run:
                    pass
                if "batch_size" in options:
                    self.assertFalse(sent.is_set())
                    self.assertTrue(exporter.submit(record()))
                self.assertTrue(sent.wait(2))
                self.assertTrue(exporter.flush())
                self.assertEqual(batches[0][0], run.record)
                self.assertEqual(tracer.lost, 0)
                self.assertEqual(exporter.stats()["delivered"], options.get("batch_size", 1))

    def test_utf8_and_array_overhead(self):
        row = record()
        row["run"]["name"] = "测试"
        length = size(row)
        batches = []
        exporter = self.exporter(batches.append, batch_bytes=2 * length + 2)
        self.assertTrue(exporter.submit(row))
        self.assertTrue(exporter.submit(row))
        self.assertTrue(exporter.flush())
        self.assertEqual(batches, [[row], [row]])
        tiny = self.exporter(batches.append, batch_bytes=length + 1)
        self.assertFalse(tiny.submit(row))
        self.assertEqual(tiny.stats()["overflow"], 1)

    def test_in_flight_capacity_and_timeout(self):
        for limits in (dict(max_records=1), dict(max_bytes=size(record()))):
            with self.subTest(limits=limits):
                started, release = Event(), Event()

                def blocked(rows):
                    started.set()
                    release.wait(5)

                exporter = self.exporter(blocked, batch_size=1, **limits)
                self.addCleanup(release.set)
                self.assertTrue(exporter.submit(record()))
                self.assertTrue(started.wait(2))
                self.assertFalse(exporter.submit(record(2)))
                self.assertFalse(exporter.flush(0))
                self.assertFalse(exporter.close(1))
                self.assertFalse(exporter.submit(record(3)))
                self.assertEqual(exporter.stats(), dict(
                    accepted=1, delivered=0, archived=0, failed=0, overflow=1, invalid=0,
                    rejected_closed=1, retries=0, pending=1, pending_bytes=size(record()),
                    in_flight=1, timeouts=2))
                release.set()
                self.assertTrue(exporter.close())
                self.assertTrue(exporter.close(0))
                self.assertEqual(exporter.stats()["pending_bytes"], 0)

    def test_retry_rebuilds_snapshot_and_accepts_duplicate_ack(self):
        seen = []

        def mutate(rows):
            seen.append(rows[0]["run"]["name"])
            rows[0]["run"]["name"] = "modified"
            if len(seen) < 3:
                raise RetryableExportError("PRIVATE")
            return 0

        exporter = self.exporter(mutate)
        original = record()
        self.assertTrue(exporter.submit(original))
        original["run"]["name"] = "modified"
        with patch("seikotrace.exporter.sleep") as sleep:
            self.assertTrue(exporter.flush())
            self.assertEqual([c.args[0] for c in sleep.call_args_list], [0.1, 0.2])
        self.assertEqual(seen, ["inspect"] * 3)
        self.assertEqual(exporter.stats()["retries"], 2)
        self.assertEqual(exporter.stats()["delivered"], 1)

    def test_failure_does_not_stop_next_batch(self):
        sink = Mock(side_effect=[RetryableExportError(), RetryableExportError(),
                                 ValueError("PRIVATE"), True, -1, 2, None])
        exporter = self.exporter(sink, batch_size=1, retry_ms=1, max_retries=1)
        for index in range(1, 7):
            self.assertTrue(exporter.submit(record(index)))
        self.assertTrue(exporter.close())
        self.assertEqual(exporter.stats()["retries"], 1)
        self.assertEqual(exporter.stats()["failed"], 5)
        self.assertEqual(exporter.stats()["delivered"], 1)
        self.assertNotIn("PRIVATE", str(exporter.stats()))

    def test_concurrent_producers_and_waiters(self):
        received = []
        exporter = self.exporter(received.extend, batch_size=7)
        with ThreadPoolExecutor(max_workers=8) as pool:
            self.assertTrue(all(pool.map(lambda i: exporter.submit(record(i)), range(1, 101))))
            self.assertTrue(all(pool.map(lambda i: exporter.flush() if i % 2 else exporter.close(),
                                         range(16))))
        self.assertCountEqual([row["run"]["traceId"] for row in received],
                              [f"{i:032x}" for i in range(1, 101)])
        self.assertEqual(exporter.stats()["pending"], 0)

    def test_inherited_exporter_never_enqueues_on_a_missing_worker(self):
        exporter = self.exporter(Mock(return_value=1))
        tracer = create_tracer(app="demo", on_run_end=exporter.on_run_end)
        with patch("os.getpid", return_value=-1):
            for method in (exporter.stats, exporter.flush, exporter.close, lambda: exporter.submit(record())):
                with self.assertRaisesRegex(RuntimeError, "after fork"):
                    method()
            with tracer.run("inspect") as run:
                run.set_status("ok")
            self.assertEqual(tracer.lost, 1)
        self.assertEqual(exporter.stats()["accepted"], 0)
        self.assertTrue(exporter.submit(record()))
        self.assertTrue(exporter.close())
        self.assertEqual(exporter.stats()["delivered"], 1)
