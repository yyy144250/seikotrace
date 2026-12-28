"""Read-only loopback workbench for v1 journals or a caller-owned data source."""

import json
import os
import re
import secrets
import signal
import stat
from collections.abc import Mapping
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from inspect import isasyncgenfunction, iscoroutinefunction
from pathlib import Path
from threading import Lock
from time import time_ns

from .contract import parse_context_record
from .cost import _rates as validate_rates
from .journal import Journal, JournalError, _unique_keys
from .summary import parse_summary, valid_window


_WEB = Path(__file__).with_name("web")
_WINDOWS = {"1h": 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000, "30d": 30 * 86_400_000}
_STEPS = {"1h": 300_000, "24h": 3_600_000, "7d": 3_600_000, "30d": 86_400_000}
_DETAIL = re.compile(r"/api/snapshot\?from=(0|[1-9][0-9]{0,15})&until=([1-9][0-9]{0,15})")
_MAX_RECORDS = 10_000
_MAX_BYTES = 32 * 1024 * 1024
_MAX_RATES = 1024 * 1024
_CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        "connect-src 'self'; img-src 'self' data:; base-uri 'none'; "
        "form-action 'none'; frame-ancestors 'none'")


class _SnapshotError(Exception):
    """Only short, fixed error codes may cross the HTTP boundary."""


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()


def _open_rates(path, flags):
    # Do not follow links or wait for a writer on a FIFO.
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY)


def _read_rates(path):
    if path is None:
        return []
    try:
        with open(path, "rb", opener=_open_rates) as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                raise _SnapshotError("rates")
            raw = stream.read(_MAX_RATES + 1)
        if len(raw) > _MAX_RATES:
            raise _SnapshotError("limit")
        rates = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_keys)
        validate_rates(rates)
        if any(row.keys() != {"provider", "model", "input", "cached", "output"} for row in rates):
            raise _SnapshotError("rates")
        return rates
    except (OSError, ValueError, RecursionError):
        raise _SnapshotError("rates") from None


def _journal_rows(paths):
    if len(paths) > 16:
        raise _SnapshotError("limit")
    try:
        for path in paths:
            empty = True
            with closing(Journal(path, max_bytes=_MAX_BYTES).read()) as rows:
                for record in rows:
                    empty = False
                    yield record
            # Journal deliberately treats a missing file as empty. A multi-file
            # report must not silently omit one of its inputs.
            if len(paths) > 1 and empty and not stat.S_ISREG(path.lstat().st_mode):
                raise _SnapshotError("journal")
    except JournalError as exc:
        code = "limit" if str(exc) == "Journal exceeds max_bytes" else "journal"
        raise _SnapshotError(code) from None
    except (OSError, ValueError, RecursionError):
        raise _SnapshotError("journal") from None


def _source_rows(read, start_ms, end_ms):
    try:
        rows = read(start_ms=start_ms, end_ms=end_ms, limit=_MAX_RECORDS + 1)
        if isinstance(rows, (str, bytes, bytearray, Mapping)):
            raise ValueError()
        try:
            for raw in rows:
                record = parse_context_record(raw)
                if not start_ms <= record["run"]["startedAt"] < end_ms:
                    raise ValueError()
                yield record
        finally:
            # In particular, release a database cursor on early rejection.
            close = getattr(rows, "close", None)
            if close is not None:
                close()
    except Exception:
        # Driver failures may include SQL, credentials, or part of a row.
        raise _SnapshotError("source") from None


def _records(rows):
    records = []
    traces, requests = set(), set()
    size = 0
    with closing(rows):
        for record in rows:
            line = _json(record)
            size += len(line) + 1  # compact UTF-8 JSON plus LF
            if len(records) >= _MAX_RECORDS or size > _MAX_BYTES:
                raise _SnapshotError("limit")
            run = record["run"]
            if run["traceId"] in traces:
                raise _SnapshotError("duplicate")
            traces.add(run["traceId"])
            for span in run["spans"]:
                if "requestId" in span:
                    if span["requestId"] in requests:
                        raise _SnapshotError("duplicate")
                    requests.add(span["requestId"])
            records.append(line)
    return b",".join(records)


class _Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        # Request targets and headers may contain user data.
        pass

    def _send(self, code, body=b"", mime="text/plain"):
        self.send_response_only(code)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", _CSP)
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        if code == 405:
            self.send_header("Allow", "GET")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def send_error(self, code, message=None, explain=None):
        # BaseHTTPRequestHandler otherwise echoes parts of malformed requests.
        self._send(code)

    def parse_request(self):
        if not super().parse_request():
            return False
        host = self.server.host
        if (self.headers.get_all("Host") != [host]
                or self.headers.get_all("Origin") not in (None, ["http://" + host])):
            self._send(403)
            return False
        if self.command != "GET":
            self._send(405)
            return False
        return self.request_version in ("HTTP/1.0", "HTTP/1.1")

    def do_GET(self):
        # BaseHTTPRequestHandler normalizes leading double slashes.
        if self.requestline.split()[1] != self.path:
            return self._send(404)
        if self.path == "/api/snapshot":
            return self._snapshot("24h" if self.server.read is not None else None)
        if self.server.read is not None and self.path.startswith("/api/snapshot?window="):
            window = self.path.partition("=")[2]
            if window in _WINDOWS:
                return self._snapshot(window)
        if self.server.summary is not None and (match := _DETAIL.fullmatch(self.path)):
            start, until = map(int, match.groups())
            if valid_window(start, until) and until - start <= _WINDOWS["24h"]:
                return self._snapshot("detail", (start, until))
        if self.path in ("/", "/index.html"):
            asset, mime = _WEB / "index.html", "text/html"
        elif re.fullmatch(r"/[a-z][a-z0-9-]*\.(js|css)", self.path):
            asset = _WEB / self.path[1:]
            mime = "text/javascript" if asset.suffix == ".js" else "text/css"
        else:
            return self._send(404)
        try:
            if asset.is_symlink() or not asset.is_file():
                return self._send(404)
            data = asset.read_bytes()
        except OSError:
            return self._send(404)
        self._send(200, data, mime)

    def _snapshot(self, window, bounds=None):
        auth = self.headers.get_all("Authorization", [])
        if (len(auth) != 1 or not auth[0].isascii()
                or not secrets.compare_digest(auth[0], "Bearer " + self.server.token)):
            return self._send(401)
        # Serialize refreshes so concurrent tabs do not multiply the memory bound.
        with self.server.refresh:
            try:
                body = self._body(window, bounds)
            except _SnapshotError as exc:
                error = {"error": str(exc)}
                if window is not None:
                    error["window"] = window
                return self._send(422, _json(error), "application/json")
            self._send(200, body, "application/json")

    def _body(self, window, bounds):
        source = b""
        if window is None:
            rows = _journal_rows(self.server.paths)
        else:
            if bounds is None:
                until = time_ns() // 1_000_000
                start = until - _WINDOWS[window]
            else:
                start, until = bounds
            query = {"window": window, "from": start, "until": until}
            if self.server.summary is not None and bounds is None:
                rates = _read_rates(self.server.rates)
                step = _STEPS[window]
                try:
                    raw = self.server.summary(start_ms=start, end_ms=until, step_ms=step, rates=rates)
                    summary = parse_summary(raw, start, until, step)
                except Exception:
                    raise _SnapshotError("source") from None
                return _json(dict(version=2, demo=self.server.demo, source=query, **summary))
            rows = _source_rows(self.server.read, start, until)
            source = b',"source":' + _json(query)
        # Only hold serialized rows, and send nothing until all inputs validate.
        return b"".join((b'{"version":1,"records":[', _records(rows),
                         b'],"rates":', _json(_read_rates(self.server.rates)),
                         b',"demo":', _json(self.server.demo), source, b'}'))


class _Server(ThreadingHTTPServer):
    # Let server_close drain active responses before the CLI exits.
    daemon_threads = False

    def __init__(self, paths=(), *, read=None, summary=None, rates=None, port=0, demo=False):
        self.read = read
        self.summary = summary
        self.paths = () if read is not None else tuple(map(Path, paths)) or (Path("seikotrace.jsonl"),)
        self.rates = rates
        self.demo = demo
        self.refresh = Lock()
        self.token = secrets.token_hex(32)
        super().__init__(("127.0.0.1", port), _Handler)
        self.host = f"127.0.0.1:{self.server_port}"

    def handle_error(self, request, client_address):
        # Never send exceptions or paths to the terminal on a broken connection.
        pass


def serve(paths, *, rates, port, demo):
    """Run the CLI workbench in the foreground until Ctrl+C or SIGTERM."""
    _serve(_Server(paths, rates=rates, port=port, demo=demo))


def serve_workbench(read, *, summary=None, rates=None, port=0, demo=False):
    """Serve a caller-owned data source on loopback in the foreground.

    Call from the main thread. By default authorized refreshes invoke synchronous
    read(*, start_ms, end_ms, limit) on a request thread. Acquire a connection
    there and yield v1 context dicts for start_ms <= run.startedAt < end_ms
    (Unix milliseconds). Use the supplied limit of 10,001 to expose overflow.
    Scope access in your query and set a database timeout. Reads are serialized.

    For larger histories pass summary(*, start_ms, end_ms, step_ms, rates).
    This synchronous callback returns a scope and sparse UTC buckets for the
    overview. The reader then serves only selected ranges up to 24 hours.
    Both callbacks must enforce the same permissions and fixed scope.

    Pass a local price-list path as rates. The printed URL grants read access.
    Stop with Ctrl+C or SIGTERM. Active reads drain before this function returns.
    """
    for callback in (read,) if summary is None else (read, summary):
        if (not callable(callback) or iscoroutinefunction(callback) or isasyncgenfunction(callback)
                or iscoroutinefunction(callback.__call__) or isasyncgenfunction(callback.__call__)):
            raise TypeError("Expected a synchronous reader")
    if type(port) is not int or not 0 <= port <= 65535:
        raise ValueError("Expected a port from 0 to 65535")
    if type(demo) is not bool:
        raise TypeError("Expected a boolean demo flag")
    path = None if rates is None else Path(rates)
    _serve(_Server(read=read, summary=summary, rates=path, port=port, demo=demo))


def _serve(server):
    with server:
        previous = signal.signal(signal.SIGTERM, signal.default_int_handler)
        try:
            print(f"http://{server.host}/#{server.token}", flush=True)
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            signal.signal(signal.SIGTERM, previous)
