"""Read-only loopback workbench for local v1 journals."""

import json
import os
import re
import secrets
import signal
import stat
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock

from .cost import _rates as validate_rates
from .journal import Journal, JournalError, _unique_keys


_WEB = Path(__file__).with_name("web")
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


def _records(paths):
    if len(paths) > 16:
        raise _SnapshotError("limit")
    records = []
    traces, requests = set(), set()
    size = 0
    try:
        for path in paths:
            start = len(records)
            with closing(Journal(path, max_bytes=_MAX_BYTES).read()) as rows:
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
            # Journal deliberately treats a missing file as empty. A multi-file
            # report must not silently omit one of its inputs.
            if len(paths) > 1 and len(records) == start:
                if not stat.S_ISREG(path.lstat().st_mode):
                    raise _SnapshotError("journal")
    except JournalError as exc:
        code = "limit" if str(exc) == "Journal exceeds max_bytes" else "journal"
        raise _SnapshotError(code) from None
    except (OSError, ValueError, RecursionError):
        raise _SnapshotError("journal") from None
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
            return self._snapshot()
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

    def _snapshot(self):
        auth = self.headers.get_all("Authorization", [])
        if (len(auth) != 1 or not auth[0].isascii()
                or not secrets.compare_digest(auth[0], "Bearer " + self.server.token)):
            return self._send(401)
        # Serialize refreshes so concurrent tabs do not multiply the memory bound.
        with self.server.refresh:
            try:
                # Only hold serialized rows, and send nothing until all inputs validate.
                body = b"".join((b'{"version":1,"records":[', _records(self.server.paths),
                                 b'],"rates":', _json(_read_rates(self.server.rates)),
                                 b',"demo":', _json(self.server.demo), b'}'))
            except _SnapshotError as exc:
                return self._send(422, _json({"error": str(exc)}), "application/json")
            self._send(200, body, "application/json")


class _Server(ThreadingHTTPServer):
    # Let server_close drain active responses before the CLI exits.
    daemon_threads = False

    def __init__(self, paths=(), *, rates=None, port=0, demo=False):
        self.paths = tuple(map(Path, paths)) or (Path("seikotrace.jsonl"),)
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
    with _Server(paths, rates=rates, port=port, demo=demo) as server:
        previous = signal.signal(signal.SIGTERM, signal.default_int_handler)
        try:
            print(f"http://{server.host}/#{server.token}", flush=True)
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            signal.signal(signal.SIGTERM, previous)
