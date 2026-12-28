import unittest

from seikotrace import create_tracer


class FlowTests(unittest.TestCase):
    def test_invalid_replacement_does_not_keep_stale_match(self):
        with create_tracer(app="demo").run("test") as run:
            with run.tool("lookup") as tool:
                tool.output("same", "original")
                tool.output("same", "x" * 2097153)
        self.assertFalse(run.record["flow"]["sources"])
        self.assertNotIn("outputBytes", run.record["run"]["spans"][0])
        self.assertEqual(run.record["flow"]["dropped"], 1)

    def test_exact_copies_and_private_fields(self):
        config = {"lookup": ["text"]}
        tracer = create_tracer(app="demo", tool_fields=config)
        config["lookup"].append("secret")
        text = '{"text":"你好","secret":"private"}'
        for _ in range(2):
            with tracer.run("test") as run:
                for ref in ("a", "b"):
                    with run.tool("lookup") as tool:
                        tool.input("private")
                        tool.output(ref, text)
                with run.model("chat", provider="demo", model="mini") as model:
                    model.context([("a", text), ("b", text), ("b", text), ("a", "changed"), ("c", text)])
            row = run.record
            self.assertEqual([s["repeated"] for s in row["run"]["spans"][:2]], [False, True])
            self.assertEqual(row["flow"]["events"][0]["unknown"], 2)
            a, b = row["flow"]["sources"]
            self.assertEqual(a["fields"], [dict(name="text", bytes=8)])
            self.assertEqual(b["preparedBytes"], 2 * len(text.encode()))
            self.assertEqual((a["preparedCopies"], b["preparedRequests"], b["sentCopies"]), (1, 1, 0))
            self.assertNotIn("private", str(row))
            self.assertNotIn("secret", str(row))

    def test_ambiguous_and_failed_tool(self):
        with create_tracer(app="demo").run("test") as run:
            for _ in range(2):
                with run.tool("lookup") as tool:
                    tool.output("same", "ok")
            with self.assertRaises(RuntimeError):
                with run.tool("lookup") as tool:
                    tool.output("other", "ok")
                    raise RuntimeError()
            with run.model("chat", provider="demo", model="mini") as model:
                model.context([("same", "ok"), ("other", "ok")])
        flow = run.record["flow"]
        self.assertEqual(len(flow["sources"]), 1)
        self.assertEqual(flow["dropped"], 1)
        self.assertEqual(flow["events"][0]["unknown"], 2)

    def test_limits(self):
        for config in ({"find": ["token", "token"]}, {"find": ["constructor"]}, {"find": "key"}):
            with self.assertRaises(ValueError):
                create_tracer(app="demo", tool_fields=config)
        with create_tracer(app="demo").run("test") as run:
            for text in ("\ud800", "你" * 800000):
                with run.tool("lookup") as tool:
                    tool.output("a", text)
            with run.model("chat", provider="demo", model="mini") as model:
                model.context([None] * 257)
                for _ in range(513):
                    model.context([])
        self.assertEqual(run.record["flow"]["dropped"], 4)
        self.assertEqual(len(run.record["flow"]["events"]), 512)
