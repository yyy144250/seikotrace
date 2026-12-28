"""One operation owns its spans. Callback IDs and business data stay outside."""

from __future__ import annotations

import asyncio
from concurrent.futures import CancelledError
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from inspect import isawaitable, iscoroutine, iscoroutinefunction
from secrets import token_hex
from threading import RLock
from time import monotonic_ns, time_ns
from typing import Callable

from .contract import clean_usage, parse_context_record, valid_key, valid_name
from .flow import Flow, field_config, transport_gap

_LIMIT_MS = 86_400_000


def _failure(exc):
    return "canceled" if isinstance(exc, (asyncio.CancelledError, CancelledError, KeyboardInterrupt)) else "error"


def _status(value):
    return type(value) is str and value in ("ok", "error", "unknown", "canceled")


class Tracer:
    def __init__(self, *, app: str, environment: str = "default",
                 on_run_end: Callable[[dict], None] | None = None, tool_fields=None):
        self._fields = field_config(tool_fields)
        if not valid_key(app) or not valid_key(environment):
            raise ValueError("Expected static app and environment keys")
        if on_run_end is not None and (not callable(on_run_end) or iscoroutinefunction(on_run_end)
                                       or iscoroutinefunction(on_run_end.__call__)):
            raise TypeError("Expected a synchronous on_run_end")
        self._app, self._environment, self._sink = app, environment, on_run_end
        self._lock = RLock()
        self._lost = 0

    @property
    def lost(self):
        with self._lock:
            return self._lost

    @contextmanager
    def run(self, name: str):
        run = Run(self._app, self._environment, name, self._fields)
        try:
            yield run
        except BaseException as exc:
            run.set_status(_failure(exc))
            raise
        finally:
            try:
                run._close()
                if self._sink is not None:
                    result = self._sink(run.record)
                    if isawaitable(result):
                        if iscoroutine(result):
                            result.close()
                        raise TypeError("on_run_end returned an awaitable")
            except Exception:
                # Reporting failure must not change the business result.
                with self._lock:
                    self._lost += 1


def create_tracer(**options) -> Tracer:
    return Tracer(**options)


class Tool:
    def __init__(self, run, span_id):
        self._run, self._id = run, span_id

    def input(self, text):
        self._run.tool_input(self._id, text)

    def output(self, ref, text):
        self._run.tool_output(self._id, ref, text)


class Model:
    def __init__(self, run, span_id):
        self._run, self._id, self._usage = run, span_id, None

    def set_usage(self, **counts):
        self._usage = clean_usage(counts)

    def context(self, items):
        self._run.prepared(self._id, items)


class Run:
    def __init__(self, app, environment, name, fields):
        self._flow = Flow(fields)
        if not valid_name(name):
            raise ValueError("Expected a static operation name")
        self._lock = RLock()
        self._parent = ContextVar("seikotrace_parent", default=None)
        self._start = monotonic_ns()
        self._data = dict(version=1, app=app, environment=environment, traceId=token_hex(16),
                          name=name, status="unknown", startedAt=time_ns() // 1_000_000,
                          spans=[], dropped=0)
        self._open = {}
        self._closed = False
        self._record = None

    @property
    def trace_id(self) -> str:
        return self._data["traceId"]

    @property
    def record(self) -> dict:
        with self._lock:
            if self._record is None:
                raise RuntimeError("No complete record. Exit the run and check tracer.lost")
            return deepcopy(self._record)

    def _elapsed(self):
        return (monotonic_ns() - self._start) // 1_000_000

    def set_status(self, value: str):
        with self._lock:
            if not self._closed and _status(value):
                self._data["status"] = value

    def drop(self):
        with self._lock:
            if not self._closed:
                self._data["dropped"] = min(10**9, self._data["dropped"] + 1)

    def start(self, kind, name, *, parent_id=None, provider=None, model=None):
        with self._lock:
            if self._closed:
                return None
            if (type(kind) is not str or kind not in ("step", "model", "tool")
                    or not valid_name(name) or len(self._data["spans"]) >= 256
                    or kind == "model" and not (valid_key(provider) and valid_name(model))):
                return self.drop()
            span_id = token_hex(8)
            row = dict(id=span_id, kind=kind, name=name, status="unknown",
                       startMs=min(_LIMIT_MS, self._elapsed()))
            if kind == "model":
                row.update(provider=provider, model=model)
            if parent_id is not None:
                if type(parent_id) is str and parent_id in self._open:
                    row["parentId"] = parent_id
                else:
                    self.drop()
            self._data["spans"].append(row)
            self._open[span_id] = row
            return span_id

    def tool_input(self, span_id, text):
        with self._lock:
            row = self._open.get(span_id)
            if row and row["kind"] == "tool":
                self._flow.tool_input(row, text)

    def tool_output(self, span_id, ref, text):
        with self._lock:
            row = self._open.get(span_id)
            if row and row["kind"] == "tool":
                self._flow.capture(row, ref, text)

    def prepared(self, span_id, items, unknown=0):
        with self._lock:
            row = self._open.get(span_id)
            if row and row["kind"] == "model":
                self._flow.observe("prepared", self._flow.match(items, unknown), modelId=span_id)

    def end(self, span_id, status, usage=None, *, local_hit=False):
        with self._lock:
            if self._closed or span_id is None:
                return
            row = self._open.pop(span_id, None)
            if row is None:
                return self.drop()
            row.update(status=status if _status(status) else "unknown",
                       durationMs=min(self._elapsed(), _LIMIT_MS) - row["startMs"])
            if row["kind"] == "tool":
                self._flow.finish_tool(row)
            if local_hit and row["kind"] == "model" and row["status"] == "ok":
                flow = self._flow.value
                flow["localHits"] = flow.get("localHits", 0) + 1
                usage = dict(input=0, output=0)
            if row["kind"] == "model" and usage is not None:
                cleaned = clean_usage(usage)
                if cleaned is not None:
                    row["usage"] = cleaned

    @contextmanager
    def _span(self, kind, name, **labels):
        span_id = self.start(kind, name, parent_id=self._parent.get(), **labels)
        token = self._parent.set(span_id)
        factory = {"model": Model, "tool": Tool}.get(kind)
        handle = factory(self, span_id) if factory else None
        status = "ok"
        try:
            yield handle
        except BaseException as exc:
            status = _failure(exc)
            raise
        finally:
            self._parent.reset(token)
            self.end(span_id, status, handle._usage if isinstance(handle, Model) else None)

    def step(self, name):
        return self._span("step", name)

    def httpx_hooks(self, *, asynchronous=False):
        from .transport import httpx_hooks
        return httpx_hooks(self, asynchronous=asynchronous)

    def dispatch(self, items, unknown=0):
        with self._lock:
            if not self._closed:
                return self._flow.dispatch(items, unknown)

    def returned(self, ticket, status):
        with self._lock:
            if not self._closed:
                self._flow.returned(ticket, status)

    def langchain(self, *, provider: str, model: str):
        """Attach one handler to the root of a LangChain or LangGraph run."""
        try:
            from .langchain import LangChainHandler
        except ModuleNotFoundError as exc:
            if exc.name != "langchain_core":
                raise
            raise ImportError("Install the seikotrace[langchain] extra") from None
        return LangChainHandler(self, provider=provider, model=model)

    def tool(self, name):
        return self._span("tool", name)

    def model(self, name, *, provider, model):
        return self._span("model", name, provider=provider, model=model)

    def _close(self):
        with self._lock:
            for span_id in list(self._open):
                self.drop()
                self.end(span_id, "unknown")
            elapsed = self._elapsed()
            if elapsed > _LIMIT_MS:
                self.drop()
            self._data["durationMs"] = min(elapsed, _LIMIT_MS)
            flow = self._flow.close()
            if transport_gap(flow, self._data["spans"]):
                self.drop()
            self._closed = True
            self._record = parse_context_record(dict(version=1, run=self._data, flow=flow))
