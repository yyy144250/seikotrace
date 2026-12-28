import io
import json
import os
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import closing, redirect_stderr, redirect_stdout
from http.client import HTTPConnection
from pathlib import Path
from threading import Event, Thread
from unittest.mock import patch

from seikotrace import Journal, ui
from seikotrace.__main__ import main
from test_analysis import RATES, record


@unittest.skipUnless(os.name == "posix", "journal requires POSIX")
class WorkbenchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.a, self.b, self.rates = (self.root / name for name in ("PRIVATE-a", "b", "rates"))

    def start(self, *paths, **options):
        server = ui._Server(paths, **options)
        self.addCleanup(server.server_close)
        self.assertEqual(server.server_address[0], "127.0.0.1")
        self.assertRegex(server.token, r"^[0-9a-f]{64}$")
        self.server = server
        self.auth = ("Authorization", "Bearer " + server.token)
        thread = Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)

    def request(self, status, target="/api/snapshot", *, headers=(), method="GET", host=None):
        with closing(HTTPConnection(self.server.host, timeout=5)) as conn:
            conn.putrequest(method, target, skip_host=True)
            conn.putheader("Host", host or self.server.host)
            for name, value in headers:
                conn.putheader(name, value)
            conn.endheaders()
            response = conn.getresponse()
            body = response.read()
            self.assertEqual(response.status, status)
            self.assertEqual(response.getheader("Cache-Control"), "no-store")
            self.assertEqual(response.getheader("Referrer-Policy"), "no-referrer")
            self.assertEqual(response.getheader("X-Frame-Options"), "DENY")
            self.assertIn("script-src 'self'", response.getheader("Content-Security-Policy"))
            self.assertIsNone(response.getheader("Access-Control-Allow-Origin"))
            self.assertNotIn(self.server.token.encode(), body)
            self.assertNotIn(b"PRIVATE", body)
            return body

    def snapshot(self, error=None):
        data = self.request(422 if error else 200, headers=[self.auth])
        if error:
            self.assertEqual(json.loads(data), {"error": error})
        else:
            return json.loads(data)

    def test_loopback_boundary(self):
        self.start(self.a)
        origin = ("Origin", "http://" + self.server.host)
        self.request(200, headers=[origin, self.auth])
        for host in ("127.0.0.1", "127.0.0.1:0", "localhost:" + str(self.server.server_port)):
            self.request(403, headers=[self.auth], host=host)
        for extra in ([("Host", self.server.host)], [("Origin", "null")],
                      [origin, origin], [("Origin", "http://127.0.0.1")]):
            self.request(403, headers=[self.auth, *extra])
        for headers in ([], [("Authorization", "Bearer bad")], [self.auth, self.auth]):
            self.request(401, headers=headers)
        for method in ("POST", "OPTIONS", "HEAD"):
            self.request(405, headers=[self.auth], method=method)

    def test_static_allowlist(self):
        self.start(self.a)
        self.assertEqual(self.request(200, "/"), self.request(200, "/index.html"))
        for path in ("/app.js", "/engine.js", "/styles.css"):
            self.assertTrue(self.request(200, path))
        for path in ("//app.js", "/../ui.py", "/%2e%2e/app.js", "/sub/app.js", "/.env",
                     "/app.js?file=PRIVATE", "/api/snapshot?file=PRIVATE", "/api/other"):
            self.request(404, path, headers=[self.auth])

    def test_missing_then_appended_and_rates_reloaded(self):
        self.rates.write_text(json.dumps(RATES), encoding="utf-8")
        self.start(self.a, demo=True, rates=self.rates)
        self.assertEqual(self.snapshot(), dict(version=1, records=[], rates=RATES, demo=True))
        self.assertFalse(self.a.exists())
        Journal(self.a).append(record())
        self.rates.write_text("[]", encoding="utf-8")
        self.assertEqual(self.snapshot(), dict(version=1, records=[record()], rates=[], demo=True))
        self.a.chmod(0o644)
        self.snapshot("journal")
        self.a.chmod(0o600)
        with self.a.open("ab") as stream:
            stream.write(b"PRIVATE\n")
        self.snapshot("journal")

    def test_rates_do_not_leak(self):
        self.start(self.a, rates=self.rates)
        self.snapshot("rates")
        raw = json.dumps(RATES)
        for bad in ("PRIVATE", "\ufeff" + raw, raw.replace('"input": 2', '"input":2,"in\\u0070ut":0'),
                    json.dumps([dict(RATES[0], secret="PRIVATE")]),
                    json.dumps(RATES * 2), json.dumps([dict(RATES[0], input=-1)])):
            self.rates.write_text(bad, encoding="utf-8")
            self.snapshot("rates")
        self.rates.write_bytes(b" " * (1024 * 1024) + b"[]")
        self.snapshot("limit")

    def test_multiple_files_and_replays(self):
        self.start(self.a, self.b)
        a, b = record(), record(2)
        for item in (a, b):
            item["run"]["spans"][1]["requestId"] = "12345678-1234-1234-1234-123456789abc"
        Journal(self.a).append(a)
        self.snapshot("journal")
        self.b.touch(mode=0o600)
        self.assertEqual(self.snapshot()["records"], [a])
        Journal(self.b).append(record())
        self.snapshot("duplicate")
        self.b.write_bytes(b"")
        Journal(self.b).append(b)
        self.snapshot("duplicate")
        self.b.write_bytes(b"")
        Journal(self.b).append(record(2))
        self.assertEqual(self.snapshot(), dict(version=1, records=[a, record(2)], rates=[], demo=False))
        with patch.object(ui, "_MAX_RECORDS", 1):
            self.snapshot("limit")
        with patch.object(ui, "_MAX_BYTES", max(self.a.stat().st_size, self.b.stat().st_size)):
            self.snapshot("limit")

    def test_file_count_limit(self):
        self.start(*([self.a] * 17))
        self.snapshot("limit")

    def test_close_waits_for_active_snapshot(self):
        self.start(self.a)
        entered, release = Event(), Event()

        def paused(paths):
            entered.set()
            release.wait(5)
            return b""

        with patch.object(ui, "_records", paused), ThreadPoolExecutor(2) as pool:
            response = pool.submit(self.snapshot)
            try:
                self.assertTrue(entered.wait(5))
                self.server.shutdown()
                closed = pool.submit(self.server.server_close)
                with self.assertRaises(TimeoutError):
                    closed.result(0.1)
            finally:
                release.set()
            self.assertEqual(response.result(5)["records"], [])
            closed.result(5)

    def test_cli(self):
        with patch.object(ui._Server, "serve_forever", autospec=True) as run:
            with redirect_stdout(io.StringIO()) as out:
                main(["ui", "--port", "0"])
            self.assertRegex(out.getvalue(), r"^http://127\.0\.0\.1:\d+/#([0-9a-f]{64})\n$")
            self.assertEqual(run.call_args.args[0].paths, (Path("seikotrace.jsonl"),))
            with redirect_stdout(io.StringIO()):
                main(["ui", str(self.a), "--rates", str(self.rates), str(self.b), "--demo"])
            server = run.call_args.args[0]
            self.assertEqual((server.paths, server.rates, server.demo), ((self.a, self.b), self.rates, True))
        with patch.object(ui, "serve") as serve:
            for flags in (["--port", "-1"], ["--port", "65536"], ["--port", "PRIVATE"],
                          ["--rates"], ["--rates", "PRIVATE", "--rates", "other"], ["--demo", "--demo"],
                          ["--port", "1", "--port", "2"], ["--rat", "PRIVATE"], ["--PRIVATE"]):
                with redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
                    main(["ui", *flags])
                self.assertNotIn("PRIVATE", err.getvalue())
            serve.assert_not_called()

    def test_sqlite_source_windows_and_reload(self):
        now = 1_700_000_000_000
        hour = 3_600_000
        sample = record()
        sample["run"]["startedAt"] = now - 24 * hour
        with closing(sqlite3.connect(self.a)) as db:
            db.execute("CREATE TABLE runs (started INTEGER, payload TEXT)")
            db.execute("INSERT INTO runs VALUES (?, ?)", (sample["run"]["startedAt"], json.dumps(sample)))
            db.commit()
        calls = []

        def read(*, start_ms, end_ms, limit):
            calls.append((start_ms, end_ms, limit))
            with closing(sqlite3.connect(self.a)) as db:
                for (payload,) in db.execute(
                    "SELECT payload FROM runs WHERE started >= ? AND started < ? LIMIT ?",
                    (start_ms, end_ms, limit),
                ):
                    yield json.loads(payload)

        self.rates.write_text(json.dumps(RATES), encoding="utf-8")
        self.start(read=read, rates=self.rates, demo=True)
        with patch.object(ui, "time_ns", return_value=now * 1_000_000 + 999_999):
            for key, hours in ((None, 24), ("1h", 1), ("24h", 24), ("7d", 168), ("30d", 720)):
                target = "/api/snapshot" + (f"?window={key}" if key else "")
                data = json.loads(self.request(200, target, headers=[self.auth]))
                start = now - hours * hour
                self.assertEqual(calls.pop(), (start, now, 10_001))
                self.assertEqual(data, {"version": 1, "demo": True, "rates": RATES,
                                        "records": [] if hours == 1 else [sample],
                                        "source": {"window": key or "24h", "from": start, "until": now}})
            self.rates.write_text("PRIVATE", encoding="utf-8")
            self.source_error("rates", "7d")

    def source_error(self, code, key=None):
        target = "/api/snapshot" + (f"?window={key}" if key else "")
        body = self.request(422, target, headers=[self.auth])
        self.assertEqual(json.loads(body), {"error": code, "window": key or "24h"})

    def test_no_query_before_authorization_or_outside_allowlist(self):
        calls = []
        self.start(read=lambda **kwargs: calls.append(kwargs) or [])
        self.request(401)
        self.request(401, "/api/snapshot?window=7d")
        self.request(403, headers=[self.auth, ("Origin", "null")])
        self.request(403, headers=[self.auth], host="localhost")
        self.request(405, method="POST", headers=[self.auth])
        for query in ("", "window=1d", "window=24H", "window=24h&window=7d",
                      "window=7d&limit=1", "window=%31h", "sql=PRIVATE"):
            self.request(404, "/api/snapshot?" + query, headers=[self.auth])
        self.assertEqual(calls, [])
        self.start(self.a)
        self.request(404, "/api/snapshot?window=24h", headers=[self.auth])
        self.assertNotIn("source", self.snapshot())

    def test_source_rejects_bad_rows_and_redacts_callback_errors(self):
        def fail():
            yield record()
            raise RuntimeError("PRIVATE database driver")

        def read(**bounds):
            if rows is None:
                raise OSError("PRIVATE connection")
            return rows

        self.start(read=read)
        with patch.object(ui, "time_ns", return_value=86_400_010 * 1_000_000):
            for rows in (None, "", {}, [dict(record(), content="PRIVATE")], fail()):
                self.source_error("source")
            for when in (9, 86_400_010):
                rows = [record()]
                rows[0]["run"]["startedAt"] = when
                self.source_error("source")
            rows = [record(), record()]
            self.source_error("duplicate")
            rows = [record(), record(2)]
            for item in rows:
                item["run"]["spans"][1]["requestId"] = "12345678-1234-1234-1234-123456789abc"
            self.source_error("duplicate")
            rows = [record()]
            self.assertEqual(self.snapshot()["records"], rows)

    def test_source_limits_and_early_cursor_release(self):
        closed = Event()

        def read(*, start_ms, end_ms, limit):
            try:
                for index in range(1, limit + 1):
                    item = record(index)
                    item["run"]["startedAt"] = end_ms - 1
                    yield item
                raise RuntimeError("read past limit")
            finally:
                closed.set()

        self.start(read=read)
        self.source_error("limit", "30d")
        self.assertTrue(closed.is_set())
        closed.clear()
        with patch.object(ui, "_MAX_BYTES", 1):
            self.source_error("limit")
        self.assertTrue(closed.is_set())

    def test_public_source_entry_point(self):
        def read(**bounds):
            return []

        with patch.object(ui._Server, "serve_forever", autospec=True) as run:
            with redirect_stdout(io.StringIO()) as out:
                ui.serve_workbench(read, rates=str(self.rates))
            server = run.call_args.args[0]
            self.assertEqual((server.read, server.paths, server.demo, server.rates), (read, (), False, self.rates))
            self.assertEqual(out.getvalue(), f"http://{server.host}/#{server.token}\n")
            run.reset_mock()
            for invalid in ({"read": None}, {"read": read, "demo": "PRIVATE"}, {"read": read, "port": -1}):
                with self.assertRaises((TypeError, ValueError)):
                    ui.serve_workbench(**invalid)
            run.assert_not_called()
