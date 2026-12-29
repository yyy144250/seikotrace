"""Optional PostgreSQL storage for one tenant, application, environment and operation.

Apply POSTGRES_SQL separately. Pass a psycopg 3 connection factory (or a pool's
connection method) using default tuple rows and JSON decoding. Connections and
statement timeouts are configured by the application, never by the workbench.
"""

from __future__ import annotations

import json
import socket
from collections.abc import Iterable, Iterator
from contextlib import closing
from pathlib import Path

from .contract import parse_context_record, valid_key, valid_name
from .cost import _rates as validate_rates
from .exporter import ArchiveOnlyError, RetryableExportError
from .journal import Journal
from .summary import parse_summary, valid_summary_window, valid_window


POSTGRES_SQL = Path(__file__).with_name("postgres.sql")
_MAX_BATCH_BYTES = 32 * 1024 * 1024
_MAX_BYTES = 4 * 1024 * 1024
_INGEST = "SELECT seikotrace.ingest(%s::text, %s::jsonb) AS inserted"
_READ = """
    SELECT record FROM seikotrace.runs
    WHERE tenant = %s AND app = %s AND environment = %s AND operation = %s
      AND started_ms >= %s AND started_ms < %s
    ORDER BY started_ms, trace_id LIMIT %s
"""
_SUMMARY = """
    SELECT bucket FROM seikotrace.summary(
        %s::text, %s::text, %s::text, %s::text, %s::bigint, %s::bigint, %s::bigint, %s::jsonb
    ) AS bucket ORDER BY (bucket->>'from')::bigint
"""


class PostgresError(ValueError):
    """Storage failure without SQL, credentials or record contents."""


class RetryablePostgresError(PostgresError, RetryableExportError):
    """An ingest can be retried with exactly the same validated batch."""


class UnconfirmedConnectionError(PostgresError, ArchiveOnlyError):
    """libpq reported a bad connection without a specific SQLSTATE."""


_RETRYABLE_STATES = {
    "08000", "08001", "08003", "08006", "08007",  # connection / unknown commit
    "40001", "40P01", "53300", "55P03",          # contention / capacity
    "57P01", "57P02", "57P03",                   # shutdown / startup
}


def _retryable(error: Exception) -> bool:
    # Unknown driver errors, including generic OperationalError, fail closed.
    try:
        if isinstance(error, RetryableExportError):
            return True
        state = getattr(error, "sqlstate", None)
        if state is not None:
            return type(state) is str and state in _RETRYABLE_STATES
        return (isinstance(error, (ConnectionResetError, ConnectionRefusedError,
                                   BrokenPipeError, TimeoutError))
                or isinstance(error, socket.gaierror) and error.errno == socket.EAI_AGAIN)
    except Exception:
        return False


def _unconfirmed_connection(error: Exception) -> bool:
    # libpq CONNECTION_BAD (1) can mean either an outage or bad credentials.
    # Do not inspect error text, assume a cause or repeat authentication.
    try:
        return getattr(error, "sqlstate", None) is None and error.pgconn.status == 1
    except Exception:
        return False


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


class PostgresStore:
    """Use append as on_run_end and pass read and summary to serve_workbench."""

    def __init__(self, connect, *, tenant: str, app: str, environment: str, name: str):
        if not callable(connect):
            raise TypeError("Expected a connection factory")
        if not (valid_key(tenant) and valid_key(app) and valid_key(environment) and valid_name(name)):
            raise PostgresError("Invalid PostgreSQL scope")
        self._connect = connect
        self._scope = (tenant, app, environment, name)

    def _record(self, raw):
        record = parse_context_record(raw)
        run = record["run"]
        if (run["app"], run["environment"], run["name"]) != self._scope[1:]:
            raise ValueError()
        return record

    def append(self, record: dict) -> int:
        """Return 1 for an insertion or 0 for an identical replay."""
        return self.append_many([record])

    def append_many(self, records: Iterable[dict]) -> int:
        """Validate up to 256 records (4 MiB each, 32 MiB total) for one atomic ingest."""
        try:
            if isinstance(records, (str, bytes, bytearray, dict)):
                raise ValueError()
            rows = []
            size = 2  # JSON array brackets
            for raw in records:
                if len(rows) >= 256:
                    raise ValueError()
                line = _json(self._record(raw))
                length = len(line.encode())
                size += length + int(bool(rows))  # one comma between records
                if length > _MAX_BYTES or size > _MAX_BATCH_BYTES:
                    raise ValueError()
                rows.append(line)
        except Exception:
            raise PostgresError("Invalid PostgreSQL batch") from None
        if not rows:
            return 0
        try:
            with self._connect() as db, db.transaction(), db.cursor() as cursor:
                cursor.execute(_INGEST, (self._scope[0], "[" + ",".join(rows) + "]"))
                inserted, = cursor.fetchone()
                if type(inserted) is not int or not 0 <= inserted <= len(rows):
                    raise ValueError()
                return inserted
        except Exception as error:
            if _retryable(error):
                raise RetryablePostgresError("PostgreSQL ingest failed") from None
            if _unconfirmed_connection(error):
                raise UnconfirmedConnectionError("PostgreSQL ingest failed") from None
            raise PostgresError("PostgreSQL ingest failed") from None

    def replay(self, journal: Journal) -> dict[str, int]:
        """Replay a snapshot in atomic batches without altering the journal.

        Earlier batches remain committed on error. Replay from the start after
        recovery. The ingest function verifies duplicates before accepting them.
        """
        if not isinstance(journal, Journal):
            raise TypeError("Expected a Journal")
        records = inserted = 0
        batch = []
        size = 2
        with closing(journal.read()) as rows:
            for record in rows:
                length = len(_json(record).encode())
                if batch and size + 1 + length > _MAX_BATCH_BYTES:
                    inserted += self.append_many(batch)
                    batch = []
                    size = 2
                size += length + int(bool(batch))
                batch.append(record)
                records += 1
                if len(batch) == 256:
                    inserted += self.append_many(batch)
                    batch = []
                    size = 2
        if batch:
            inserted += self.append_many(batch)
        return dict(records=records, inserted=inserted)

    def read(self, *, start_ms: int, end_ms: int, limit: int) -> Iterator[dict]:
        """Stream one ordered snapshot. Close the iterator if stopping early."""
        if not valid_window(start_ms, end_ms) or type(limit) is not int or not 1 <= limit <= 10_001:
            raise PostgresError("Invalid PostgreSQL read bounds")
        try:
            # A server-side cursor bounds buffering even when all rows are large.
            with self._connect() as db, db.transaction(), db.cursor(name="seikotrace_runs") as cursor:
                cursor.itersize = 4
                cursor.execute(_READ, (*self._scope, start_ms, end_ms, limit))
                for index, (raw,) in enumerate(cursor):
                    record = self._record(raw)
                    if index >= limit or not start_ms <= record["run"]["startedAt"] < end_ms:
                        raise ValueError()
                    yield record
        except Exception:
            raise PostgresError("PostgreSQL read failed") from None

    def summary(self, *, start_ms: int, end_ms: int, step_ms: int, rates=()) -> dict:
        """Query up to 1,000 UTC buckets with steps in multiples of five minutes."""
        if not valid_summary_window(start_ms, end_ms, step_ms):
            raise PostgresError("Invalid PostgreSQL summary bounds")
        try:
            validate_rates(rates)
            if any(row.keys() != {"provider", "model", "input", "cached", "output"} for row in rates):
                raise ValueError()
            prices = _json(rates)
        except Exception:
            raise PostgresError("Invalid PostgreSQL rates") from None
        try:
            with self._connect() as db, db.cursor() as cursor:
                cursor.execute(_SUMMARY, (*self._scope, start_ms, end_ms, step_ms, prices))
                _, app, environment, name = self._scope
                result = dict(scope=dict(app=app, environment=environment, name=name),
                              buckets=[row for (row,) in cursor])
                return parse_summary(result, start_ms, end_ms, step_ms)
        except Exception:
            raise PostgresError("PostgreSQL summary failed") from None
