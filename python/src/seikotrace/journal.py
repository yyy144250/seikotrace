"""Opt-in v1 JSONL journal for a trusted private POSIX directory.

Use one Journal writer per file. Threads sharing that instance are serialized.
A read snapshots the length on first iteration and never blocks an append while
the caller is processing a record. There is no rotation or process lock.

Pass journal.append as on_run_end and check tracer.lost for failures, or call
append directly to receive JournalError. Repair a partial tail before retrying.
Only static labels and validated telemetry belong in records.
"""

from __future__ import annotations

import json
import math
import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from decimal import Decimal, InvalidOperation
from threading import Lock

from .contract import parse_context_record


_MAX_LINE = 4 * 1024 * 1024  # includes LF


class JournalError(ValueError):
    """Journal failure without paths, data fragments or decoder messages."""


def _private_open(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY, 0o600)


@contextmanager
def _access(path, write):
    try:
        file = open(path, "a+b" if write else "rb", opener=_private_open)
    except FileNotFoundError:
        if write:
            raise JournalError("Cannot open journal") from None
        yield None
        return
    except (OSError, ValueError):
        raise JournalError("Cannot open journal") from None
    try:
        with file:
            info = os.fstat(file.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                    or info.st_uid != os.getuid() or info.st_mode & 0o077):
                raise JournalError("Unsafe journal file or permissions")
            yield file
    except OSError:
        raise JournalError("Journal I/O failed") from None


def _unique_keys(pairs):
    result = dict(pairs)
    if len(pairs) != len(result):
        raise ValueError()
    return result


def _decimal(token):
    # Accept 1.0 and 1e0, but never round a nonzero price to zero or a fraction to an integer.
    value = float(token)
    try:
        if math.isfinite(value) and Decimal(token) == Decimal(str(value)):
            return value
    except InvalidOperation:
        pass
    raise ValueError("Invalid JSON number")


def _parse_json(text):
    return json.loads(text, object_pairs_hook=_unique_keys, parse_float=_decimal, parse_constant=_decimal)


def _decode(line: bytes, number: int) -> dict:
    try:
        raw = _parse_json(line.decode("utf-8"))
        return parse_context_record(raw)
    except (ValueError, RecursionError):
        raise JournalError(f"Invalid journal record at line {number}") from None


class Journal:
    """Append and stream bounded, compact UTF-8 JSONL context records."""

    def __init__(self, path: str | os.PathLike[str], *, max_bytes: int = 64 * 1024 * 1024):
        if os.name != "posix" or not getattr(os, "O_NOFOLLOW", 0):
            raise JournalError("Journal requires POSIX file protections")
        if type(max_bytes) is not int or not 0 < max_bytes < 2**53:
            raise JournalError("Invalid journal max_bytes")
        try:
            name = os.fspath(path)
            if type(name) is not str or not name or "\0" in name:
                raise ValueError()
            self._path = os.path.abspath(name)
        except Exception:
            raise JournalError("Invalid journal path") from None
        self._max_bytes = max_bytes
        self._lock = Lock()

    def append(self, record: dict) -> None:
        """Validate a detached record before opening the file for append."""
        try:
            clean = parse_context_record(record)
            line = json.dumps(clean, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        except (TypeError, ValueError, RecursionError):
            raise JournalError("Invalid journal record") from None
        if len(line) > _MAX_LINE:
            raise JournalError("Journal record too large")
        if len(line) > self._max_bytes:
            raise JournalError("Journal is full")
        with self._lock, _access(self._path, True) as file:
            fd = file.fileno()
            size = os.fstat(fd).st_size
            if size + len(line) > self._max_bytes:
                raise JournalError("Journal is full")
            if size and os.pread(fd, 1, size - 1) != b"\n":
                raise JournalError("Incomplete journal tail")
            if file.write(line) != len(line):
                raise JournalError("Journal write incomplete")
            file.flush()

    def read(self) -> Iterator[dict]:
        """Yield records up to the initial length, failing at the first bad line."""
        with _access(self._path, False) as file:
            if file is None:
                return
            with self._lock:
                remaining = os.fstat(file.fileno()).st_size
            if remaining > self._max_bytes:
                raise JournalError("Journal exceeds max_bytes")
            number = 0
            while remaining:
                number += 1
                limit = min(remaining, _MAX_LINE)
                line = file.readline(limit)
                if not line.endswith(b"\n"):
                    if len(line) < limit:
                        raise JournalError(f"Journal truncated during read at line {number}")
                    if len(line) == _MAX_LINE:
                        raise JournalError(f"Journal record too large at line {number}")
                    raise JournalError(f"Incomplete journal tail at line {number}")
                remaining -= len(line)
                yield _decode(line, number)
