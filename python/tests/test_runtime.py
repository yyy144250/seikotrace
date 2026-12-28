import asyncio
import unittest
from concurrent.futures import ThreadPoolExecutor

from seikotrace import create_tracer, parse_context_record


class Runtime(unittest.TestCase):
    def test_misconfigured_async_sink_cannot_lose_data_silently(self):
        class Writer:
            async def __call__(self, record):
                pass
        with self.assertRaises(TypeError):
            create_tracer(app="demo", on_run_end=Writer())
        tracer = create_tracer(app="demo", on_run_end=lambda r: Writer()(r))
        with tracer.run("test") as run:
            run.set_status("ok")
        self.assertEqual(run.record["run"]["status"], "ok")
        self.assertEqual(tracer.lost, 1)

    def test_end_detaches_and_late_writes_ignored(self):
        tracer = create_tracer(app="demo", on_run_end=lambda r: r["run"].clear())
        with tracer.run("lookup") as run:
            with self.assertRaises(RuntimeError):
                _ = run.record
            with run.step("chain"), run.model("chat", provider="demo", model="mini") as model:
                model.set_usage(input=3, output=1, cached=0, reasoning=3, key="PRIVATE")
            run.set_status("ok")
        record = run.record
        first, second = record["run"]["spans"]
        self.assertEqual(first["id"], second["parentId"])
        self.assertEqual(second["usage"], dict(input=3, output=1, cached=0))
        self.assertNotIn("PRIVATE", str(record))
        run.set_status("error")
        run.drop()
        run.start("step", "late")
        record["run"].clear()
        self.assertEqual(run.record["run"]["status"], "ok")
        self.assertEqual(run.record["run"]["dropped"], 0)
        self.assertEqual(tracer.lost, 0)

    def test_failed_sink_preserves_business_error(self):
        tracer = create_tracer(app="demo", on_run_end=lambda r: 1 / 0)
        with self.assertRaisesRegex(RuntimeError, "private"):
            with tracer.run("job") as run:
                with run.step("chain"):
                    raise RuntimeError("private")
        self.assertEqual(tracer.lost, 1)
        self.assertEqual(run.record["run"]["status"], "error")
        self.assertNotIn("private", str(run.record))

    def test_bounded_and_incomplete(self):
        with create_tracer(app="demo").run("job") as run:
            for _ in range(300):
                run.start("step", "open")
        row = run.record["run"]
        self.assertEqual(len(row["spans"]), 256)
        self.assertEqual(row["dropped"], 300)
        self.assertEqual(row["status"], "unknown")

    def test_threads(self):
        tracer = create_tracer(app="demo")
        def work(i):
            with tracer.run("job") as run:
                with run.step("step"):
                    pass
            return parse_context_record(run.record)["run"]["traceId"]
        with ThreadPoolExecutor(8) as pool:
            self.assertEqual(len(set(pool.map(work, range(40)))), 40)


class AsyncRuntime(unittest.IsolatedAsyncioTestCase):
    async def test_independent_parents(self):
        with create_tracer(app="demo").run("job") as run:
            async def child(i):
                with run.step(f"step{i}"):
                    await asyncio.sleep(0)
                    with run.model(f"model{i}", provider="demo", model="mini"):
                        pass
            await asyncio.gather(*(child(i) for i in range(16)))
        spans = {s["name"]: s for s in run.record["run"]["spans"]}
        for i in range(16):
            self.assertEqual(spans[f"model{i}"]["parentId"], spans[f"step{i}"]["id"])

    async def test_cancellation(self):
        with self.assertRaises(asyncio.CancelledError):
            with create_tracer(app="demo").run("job") as run:
                with run.step("chain"):
                    raise asyncio.CancelledError()
        self.assertEqual(run.record["run"]["status"], "canceled")
        self.assertEqual(run.record["run"]["spans"][0]["status"], "canceled")
