import json
import unittest
from unittest.mock import Mock, patch

import test_ui
from seikotrace import ui
from test_analysis import RATES, record
from test_postgres import SCOPE, bucket


NOW = 1_700_000_000_123
DETAIL = "/api/snapshot?from=10&until=11"


class SummaryWorkbenchTests(unittest.TestCase):
    # Reuse the loopback fixture and its response-header and redaction assertions.
    setUp = test_ui.WorkbenchTests.setUp
    start = test_ui.WorkbenchTests.start
    request = test_ui.WorkbenchTests.request
    source_error = test_ui.WorkbenchTests.source_error

    def test_summary_windows_and_rate_reload_without_detail_query(self):
        read = Mock()
        summary = Mock()
        self.start(read=read, summary=summary, demo=True, rates=self.rates)
        self.rates.write_text(json.dumps(RATES), encoding="utf-8")
        hour = 3_600_000
        with patch.object(ui, "time_ns", return_value=NOW * 1_000_000 + 999_999):
            for key, hours, step in ((None, 24, hour), ("1h", 1, 300_000), ("24h", 24, hour),
                                      ("7d", 168, hour), ("30d", 720, 24 * hour)):
                start = NOW - hours * hour
                first = bucket(start, (start // step + 1) * step)
                last = bucket(NOW // step * step, NOW)
                summary.return_value = dict(scope=SCOPE, buckets=[first, last])
                path = "/api/snapshot" + (f"?window={key}" if key else "")
                data = json.loads(self.request(200, path, headers=[self.auth]))
                source = {"window": key or "24h", "from": start, "until": NOW}
                self.assertEqual(data, dict(version=2, demo=True, source=source, **summary.return_value))
                summary.assert_called_with(start_ms=start, end_ms=NOW, step_ms=step, rates=RATES)
            summary.return_value = dict(scope=SCOPE, buckets=[])
            self.rates.write_text("[]", encoding="utf-8")
            self.assertEqual(json.loads(self.request(200, headers=[self.auth]))["buckets"], [])
            self.assertEqual(summary.call_args.kwargs["rates"], [])
            summary.reset_mock()
            self.rates.write_text("PRIVATE", encoding="utf-8")
            self.source_error("rates", "30d")
            summary.assert_not_called()
        read.assert_not_called()

    def test_detail_queries_only_selected_range(self):
        read = Mock(return_value=[record()])
        summary = Mock()
        self.rates.write_text(json.dumps(RATES), encoding="utf-8")
        self.start(read=read, summary=summary, rates=self.rates)
        data = json.loads(self.request(200, DETAIL, headers=[self.auth]))
        self.assertEqual(data, dict(version=1, demo=False, records=[record()], rates=RATES,
                                    source={"window": "detail", "from": 10, "until": 11}))
        read.assert_called_once_with(start_ms=10, end_ms=11, limit=10_001)
        self.request(200, "/api/snapshot?from=0&until=86400000", headers=[self.auth])
        with patch.object(ui, "_MAX_RECORDS", 0):
            error = json.loads(self.request(422, DETAIL, headers=[self.auth]))
            self.assertEqual(error, dict(error="limit", window="detail"))
        read.return_value = [record()]
        read.return_value[0]["run"]["startedAt"] = 11
        self.assertEqual(json.loads(self.request(422, DETAIL, headers=[self.auth])),
                         dict(error="source", window="detail"))
        summary.assert_not_called()

    def test_strict_routing_and_auth_before_queries(self):
        read, summary = Mock(), Mock()
        self.start(read=read, summary=summary)
        for target in ("/api/snapshot", "/api/snapshot?window=7d", DETAIL):
            self.request(401, target)
            self.request(403, target, headers=[self.auth, ("Origin", "null")])
            self.request(405, target, headers=[self.auth], method="POST")
        for query in ("from=1&until=1", "from=10&until=1", "from=1&until=86400002",
                      "from=9007199254740991&until=9007199254740992", "from=00&until=1",
                      "from=0&until=01", "from=-1&until=1", "from=%31&until=2", "until=2&from=1",
                      "from=0&until=1&tenant=PRIVATE", "from=0&until=1&until=2", "window=detail"):
            self.request(404, "/api/snapshot?" + query, headers=[self.auth])
        self.start(read=read)
        self.request(404, DETAIL, headers=[self.auth])
        self.start(self.a)
        self.request(404, DETAIL, headers=[self.auth])
        read.assert_not_called()
        summary.assert_not_called()

    def test_rejects_untrusted_callback_data(self):
        summary = Mock()
        self.start(read=Mock(), summary=summary)
        row = bucket(NOW // 300_000 * 300_000, NOW)
        valid = dict(scope=SCOPE, buckets=[row])
        with patch.object(ui, "time_ns", return_value=NOW * 1_000_000):
            for raw in (None, dict(valid, extra="PRIVATE"), dict(valid, scope=dict(SCOPE, tenant="PRIVATE")),
                        dict(valid, scope=dict(SCOPE, name="sk-PRIVATE")), dict(valid, buckets=[row, row]),
                        dict(valid, buckets=[dict(row, sql="PRIVATE")]), dict(valid, buckets=[dict(row, runs=0)])):
                summary.return_value = raw
                self.source_error("source", "1h")
            summary.side_effect = RuntimeError("PRIVATE query")
            self.source_error("source", "1h")

    def test_public_api(self):
        async def asynchronous(**query):
            return {}

        read, summary = Mock(), Mock()
        with patch.object(ui, "_serve") as serve:
            for bad in ("PRIVATE", asynchronous):
                with self.assertRaises(TypeError):
                    ui.serve_workbench(read, summary=bad)
            serve.assert_not_called()
            ui.serve_workbench(read, summary=summary)
            server, = serve.call_args.args
            self.addCleanup(server.server_close)
            self.assertIs(server.summary, summary)
            self.assertIs(server.read, read)
