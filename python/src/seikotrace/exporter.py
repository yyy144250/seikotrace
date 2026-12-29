"""Bounded, in-memory export of validated context records."""

from __future__ import annotations

import asyncio
import json
import os
from collections import deque
from collections.abc import Callable
from inspect import isawaitable, iscoroutine, iscoroutinefunction
from threading import Condition, Thread
from time import monotonic, sleep

from .contract import parse_context_record
from .journal import Journal

_MIB = 1024 * 1024


class ArchiveOnlyError(Exception):
    """An uncertain delivery may be journaled, but must not trigger retries."""


class RetryableExportError(Exception):
    """The sink explicitly permits replay of this whole batch."""


def _bound(value: int, low: int, high: int) -> int:
    if type(value) is not int or not low <= value <= high:
        raise ValueError("Invalid batch exporter option")
    return value


class BatchExporter:
    """One FIFO worker. Use a synchronous, atomic, idempotent append_many sink.

    None or a valid insertion count (including zero) acknowledges every record.
    The optional journal covers exhausted retries and archive-only failures.
    Set I/O deadlines on the sink itself. Call close before process shutdown.
    """

    def __init__(self, append_many: Callable[[list[dict]], int | None], *,
                 max_records: int = 1024, max_bytes: int = 8 * _MIB,
                 batch_size: int = 64, batch_bytes: int = 4 * _MIB + 2,
                 interval_ms: int = 1000, max_retries: int = 3, retry_ms: int = 100,
                 fallback: Journal | None = None):
        if (not callable(append_many) or iscoroutinefunction(append_many)
                or iscoroutinefunction(append_many.__call__)):
            raise TypeError("Expected a synchronous append_many")
        if fallback is not None and not isinstance(fallback, Journal):
            raise TypeError("Expected a fallback Journal")
        self._fallback = fallback
        self._append_many = append_many
        self._max_records = _bound(max_records, 1, 65536)
        self._max_bytes = _bound(max_bytes, 1, 256 * _MIB)
        self._batch_size = _bound(batch_size, 1, 256)
        self._batch_bytes = _bound(batch_bytes, 3, 32 * _MIB)
        self._interval = _bound(interval_ms, 1, 60000) / 1000
        self._max_retries = _bound(max_retries, 0, 10)
        self._retry_ms = _bound(retry_ms, 1, 60000)
        self._pid = os.getpid()
        self._condition = Condition()
        self._queue: deque[tuple[bytes, float]] = deque()
        self._closed = False
        self._flush_until = 0
        self._counts = dict(accepted=0, delivered=0, archived=0, failed=0, overflow=0, invalid=0,
                            rejected_closed=0, retries=0, pending=0, pending_bytes=0,
                            in_flight=0, timeouts=0)
        Thread(target=self._work, name="seikotrace-export", daemon=True).start()

    def _check_owner(self) -> None:
        # Check before even acquiring the condition. The thread owning an
        # inherited lock may no longer exist, and drivers cannot be reused.
        if os.getpid() != self._pid:
            raise RuntimeError("Create a new exporter and connection pool after fork")

    def stats(self) -> dict[str, int]:
        """Pending counts include records in flight and waiting for retry."""
        self._check_owner()
        with self._condition:
            return self._counts.copy()

    def on_run_end(self, record: dict) -> None:
        """Synchronous tracer hook. Rejections are counted in exporter stats."""
        self.submit(record)

    def submit(self, record: dict) -> bool:
        """Snapshot a record without waiting for sink I/O or queue capacity."""
        self._check_owner()
        try:
            data = json.dumps(parse_context_record(record), ensure_ascii=False,
                              separators=(",", ":"), allow_nan=False).encode()
        except Exception:
            data = None
        with self._condition:
            counts = self._counts
            if self._closed:
                counts["rejected_closed"] += 1
            elif data is None:
                counts["invalid"] += 1
            elif (len(data) > 4 * _MIB or len(data) + 2 > self._batch_bytes
                  or counts["pending"] >= self._max_records
                  or counts["pending_bytes"] + len(data) > self._max_bytes):
                counts["overflow"] += 1
            else:
                self._queue.append((data, monotonic() + self._interval))
                counts["accepted"] += 1
                counts["pending"] += 1
                counts["pending_bytes"] += len(data)
                self._condition.notify_all()
                return True
            return False

    def flush(self, timeout_ms: int = 5000) -> bool:
        """Wait for earlier submissions to settle. Check failed for delivery loss."""
        return self._drain(timeout_ms, False)

    def close(self, timeout_ms: int = 5000) -> bool:
        """Stop accepting records and flush. A timeout leaves draining active."""
        return self._drain(timeout_ms, True)

    def _settled(self) -> int:
        return self._counts["accepted"] - self._counts["pending"]

    def _drain(self, timeout_ms: int, close: bool) -> bool:
        self._check_owner()
        timeout = _bound(timeout_ms, 0, 2**31 - 1) / 1000
        with self._condition:
            if close:
                self._closed = True
            target = self._flush_until = self._counts["accepted"]
            self._condition.notify_all()
            if self._condition.wait_for(lambda: self._settled() >= target, timeout):
                return True
            self._counts["timeouts"] += 1
            return False

    def _take_batch(self) -> list[bytes]:
        # Only the worker calls this under the lock, with no batch in flight.
        while True:
            if not self._queue:
                if self._closed:
                    return []
                self._condition.wait()
                continue
            count = len(self._queue)
            array_bytes = self._counts["pending_bytes"] + count + 1
            remaining = self._queue[0][1] - monotonic()
            if (count >= self._batch_size or array_bytes >= self._batch_bytes
                    or self._settled() < self._flush_until or remaining <= 0):
                break
            self._condition.wait(remaining)

        batch = []
        size = 2
        while self._queue and len(batch) < self._batch_size:
            size += len(self._queue[0][0]) + int(bool(batch))
            if size > self._batch_bytes:
                break
            batch.append(self._queue.popleft()[0])
        return batch

    def _work(self) -> None:
        while True:
            with self._condition:
                batch = self._take_batch()
                if not batch:
                    return
                self._counts["in_flight"] = len(batch)
            delivered, archived = self._deliver(batch)
            with self._condition:
                self._counts["delivered"] += delivered
                self._counts["archived"] += archived
                self._counts["failed"] += len(batch) - delivered - archived
                self._counts["pending"] -= len(batch)
                self._counts["pending_bytes"] -= sum(map(len, batch))
                self._counts["in_flight"] = 0
                del batch
                self._condition.notify_all()

    def _deliver(self, batch: list[bytes]) -> tuple[int, int]:
        """Return the counts confirmed by the sink and the fallback, respectively."""
        for attempt in range(self._max_retries + 1):
            if attempt:
                sleep(min(60000, self._retry_ms * 2 ** (attempt - 1)) / 1000)
                with self._condition:
                    self._counts["retries"] += 1
            try:
                # Rebuild even on replay. A sink may have mutated its arguments.
                result = self._append_many([json.loads(data) for data in batch])
                if isawaitable(result):
                    if iscoroutine(result):
                        result.close()
                    return 0, 0
                if result is None or (type(result) is int and 0 <= result <= len(batch)):
                    return len(batch), 0
                return 0, 0
            except ArchiveOnlyError:
                break
            except RetryableExportError:
                continue
            except (Exception, asyncio.CancelledError):
                return 0, 0

        archived = 0
        if self._fallback is not None:
            for data in batch:
                try:
                    self._fallback.append(json.loads(data))
                    archived += 1
                except (Exception, asyncio.CancelledError):
                    # A failed line must not hide successful writes or stop the worker.
                    continue
        return 0, archived
