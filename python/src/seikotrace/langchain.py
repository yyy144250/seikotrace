"""Optional LangChain and LangGraph callbacks. Imported only by Run.langchain()."""

from __future__ import annotations

import asyncio
import concurrent.futures
import hashlib
import secrets
from dataclasses import dataclass
from functools import wraps
from threading import RLock
from uuid import UUID

from langchain_core.callbacks import BaseCallbackHandler

from .content import plain_text
from .contract import clean_usage, valid_key, valid_name


def _get(obj, key, default=None):
    # LangChain sends both message objects and dictionaries.
    return obj.get(key, default) if isinstance(obj, dict) else getattr(obj, key, default)


@dataclass
class _Report:
    input: int
    output: int
    cached: int | None = None
    reasoning: int | None = None
    conflict: bool = False


# Missing data can be filled by another source. A contradictory or invalid
# split must stay unknown, even when a later source has a plausible number.
_INVALID = -1


def _split(total, *values):
    result = None
    for value in values:
        if value is None:
            continue
        if type(value) is not int or not 0 <= value <= total:
            return _INVALID
        if result is not None and result != value:
            return _INVALID
        result = value
    return result


def _detail(data, name):
    if not isinstance(data, dict) or name not in data:
        return None
    value = data[name]
    if type(value) is float and value.is_integer():
        return int(value)
    return value if value is not None else _INVALID


def _merge(first, other):
    if first is None:
        return other
    if other is None:
        return first
    if first.input != other.input or first.output != other.output:
        first.conflict = True
    else:
        first.conflict |= other.conflict
        first.cached = _split(first.input, first.cached, other.cached)
        first.reasoning = _split(first.output, first.reasoning, other.reasoning)
    return first


def _counts(data):
    if not isinstance(data, dict):
        return None
    report = None
    for left, right in (("input_tokens", "output_tokens"), ("prompt_tokens", "completion_tokens"),
                        ("inputTokens", "outputTokens"), ("promptTokens", "completionTokens")):
        pair = clean_usage({"input": data.get(left), "output": data.get(right)})
        if pair is not None:
            report = _merge(report, _Report(**pair))
    if report:
        report.cached = _split(
            report.input,
            _detail(data.get("input_token_details"), "cache_read"),
            _detail(data.get("input_tokens_details"), "cached_tokens"),
            _detail(data.get("prompt_tokens_details"), "cached_tokens"),
            _detail(data.get("promptTokensDetails"), "cachedTokens"),
            _detail(data, "prompt_cache_hit_tokens"), _detail(data, "cachedTokens"),
        )
        report.reasoning = _split(
            report.output,
            _detail(data.get("output_token_details"), "reasoning"),
            _detail(data.get("output_tokens_details"), "reasoning_tokens"),
            _detail(data.get("completion_tokens_details"), "reasoning_tokens"),
            _detail(data.get("completionTokensDetails"), "reasoningTokens"),
            _detail(data, "reasoningTokens"),
        )
    return report


def _metadata(data):
    report = None
    for key in ("usage_metadata", "token_usage", "tokenUsage", "usage"):
        report = _merge(report, _counts(_get(data, key)))
    return _merge(report, _counts(data))


def _sum_split(previous, value, count):
    if previous == _INVALID or value == _INVALID:
        return _INVALID
    if previous is None or (value is None and count):
        return None
    return previous + (value or 0)


def _possible_replay(response):
    # Some chat caches replay the original token counts with a zero cost
    # marker, but a free provider can also report zero. Neither proves a hit.
    for choices in _get(response, "generations") or []:
        for choice in choices or []:
            metadata = _get(_get(choice, "message"), "usage_metadata")
            cost = _get(metadata, "total_cost")
            if type(cost) in (int, float) and cost == 0:
                return True
    return False


def _report(response):
    output = _get(response, "llm_output")
    # LLMResult.flatten() clears token_usage after the first callback but
    # may leave other copies of the same aggregate on subsequent results.
    if _get(output, "token_usage") == {}:
        return None
    aggregate = _merge(_metadata(output), _metadata(response))
    aggregate = _merge(aggregate, _metadata(_get(response, "response_metadata")))
    rows = _get(response, "generations")
    if not isinstance(rows, list) or not rows:
        return aggregate
    total = _Report(0, 0, 0, 0)
    complete = True
    for choices in rows:
        # Alternatives for a single prompt often repeat its usage.
        row = None
        if isinstance(choices, list):
            for choice in choices:
                message = _get(choice, "message")
                row = _merge(row, _counts(_get(message, "usage_metadata")))
                row = _merge(row, _metadata(_get(message, "response_metadata")))
        if len(rows) == 1:
            return _merge(row, aggregate)
        if row is None:
            complete = False
            continue
        total.conflict |= row.conflict
        total.input += row.input
        total.output += row.output
        total.cached = _sum_split(total.cached, row.cached, row.input)
        total.reasoning = _sum_split(total.reasoning, row.reasoning, row.output)
    if complete:
        return _merge(aggregate, total)
    if aggregate:
        aggregate.conflict |= total.conflict
    return aggregate


def _is_tool(message):
    kind = _get(message, "type", _get(message, "role"))
    return kind == "tool" or (kind is None and _get(message, "tool_call_id") is not None)


def _reference(message):
    ref = _get(message, "tool_call_id")
    if _get(message, "status", "success") == "success" and isinstance(ref, str) and ref.strip():
        return ref
    return None


def _history(messages):
    items, unknown = [], 0
    if not isinstance(messages, list):
        return [], 1
    for row in messages:
        if not isinstance(row, list):
            unknown += 1
            continue
        for message in row:
            if not _is_tool(message):
                continue
            ref, text = _reference(message), plain_text(_get(message, "content"))
            if ref is None or text is None:
                unknown += 1
            else:
                items.append((ref, text))
                if len(items) > 256:
                    # Run.prepared drops oversized events.
                    return items, unknown
    return items, unknown


def _guard(method):
    @wraps(method)
    def callback(self, *args, **kwargs):
        with self._lock:
            try:
                method(self, *args, **kwargs)
            except Exception:
                # Bad telemetry must not change the application's outcome.
                self._run.drop()
    return callback


class LangChainHandler(BaseCallbackHandler):
    """Attach one handler per run to the root runnable's callbacks."""

    run_inline = True

    def __init__(self, run, *, provider: str, model: str):
        if not valid_key(provider) or not valid_name(model):
            raise ValueError("Expected static provider and model labels")
        self._run = run
        self._provider = provider
        self._model = model
        self._lock = RLock()
        self._key = secrets.token_bytes(32)
        self._active: dict[bytes, tuple[str, str]] = {}
        self._finished: set[bytes] = set()

    def _token(self, value):
        if isinstance(value, UUID):
            value = str(value)
        if isinstance(value, str) and 0 < len(value) <= 512 and value.strip():
            return hashlib.blake2s(value.encode(), key=self._key).digest()
        return None

    def _start(self, kind, name, run_id, parent_run_id, **labels):
        key = self._token(run_id)
        previous = self._active.pop(key, None)
        if previous:
            # A late completion could belong to either attempt.
            self._finished.add(key)
            self._run.end(previous[0], "unknown")
            self._run.drop()
            return None
        if key is None or key in self._finished or len(self._active) + len(self._finished) >= 256:
            self._run.drop()
            return None
        parent = self._active.get(self._token(parent_run_id))
        span = self._run.start(kind, name, parent_id=parent[0] if parent else None, **labels)
        if span is not None:
            self._active[key] = span, kind
        return span

    def _take(self, kind, run_id):
        key = self._token(run_id)
        current = self._active.get(key)
        if not current:
            return None
        if current[1] != kind:
            self._run.drop()
            return None
        del self._active[key]
        self._finished.add(key)
        return current[0]

    def _start_model(self, run_id, parent_run_id=None, metadata=None, invocation_params=None, **kwargs):
        name = _get(metadata, "ls_model_name")
        provider = _get(metadata, "ls_provider")
        # A framework default provider may just be the local class name.
        if not valid_name(name) or not valid_key(provider):
            provider = self._provider
        candidates = (name, _get(invocation_params, "model"), _get(invocation_params, "model_name"))
        model = next((value for value in candidates if valid_name(value)), self._model)
        return self._start("model", "langchain.model", run_id, parent_run_id,
                           provider=provider, model=model)

    @_guard
    def on_chat_model_start(self, serialized, messages, *, run_id, **kwargs):
        span = self._start_model(run_id, **kwargs)
        if span is not None:
            self._run.prepared(span, *_history(messages))

    @_guard
    def on_llm_start(self, serialized, prompts, *, run_id, **kwargs):
        self._start_model(run_id, **kwargs)

    @_guard
    def on_llm_end(self, response, *, run_id, **kwargs):
        span = self._take("model", run_id)
        if span is None:
            return
        usage = None
        if kwargs.get("cached") is True:
            return self._run.end(span, "ok", local_hit=True)
        elif report := _report(response):
            if (report.input or report.output) and _possible_replay(response):
                self._run.drop()
            else:
                if report.conflict:
                    self._run.drop()
                usage = clean_usage(vars(report))
        self._run.end(span, "ok", usage)

    @_guard
    def on_chain_start(self, serialized, inputs, *, run_id, parent_run_id=None, name=None, **kwargs):
        if name not in ("LangGraph", "model", "model_request", "tools"):
            name = "langchain.chain"
        self._start("step", name, run_id, parent_run_id)

    @_guard
    def on_chain_end(self, outputs, *, run_id, **kwargs):
        span = self._take("step", run_id)
        if span is not None:
            self._run.end(span, "ok")

    @_guard
    def on_tool_start(self, serialized, input_str, *, run_id, parent_run_id=None, **kwargs):
        name = _get(serialized, "name")
        named = valid_key(name)
        span = self._start("tool", name if named else "langchain.tool", run_id, parent_run_id)
        if span is not None and named and isinstance(input_str, str):
            self._run.tool_input(span, input_str)

    @_guard
    def on_tool_end(self, output, *, run_id, **kwargs):
        span = self._take("tool", run_id)
        if span is None:
            return
        status = _get(output, "status")
        text = plain_text(output if isinstance(output, str) else _get(output, "content"))
        if text is not None:
            self._run.tool_output(span, _reference(output) if _is_tool(output) else None, text)
        if status in ("canceled", "cancelled"):
            self._run.end(span, "canceled")
        else:
            self._run.end(span, "error" if status == "error" else "ok")

    def _fail(self, kind, run_id, error):
        span = self._take(kind, run_id)
        if span is not None:
            canceled = isinstance(error, (asyncio.CancelledError, concurrent.futures.CancelledError))
            self._run.end(span, "canceled" if canceled else "error")

    @_guard
    def on_chain_error(self, error, *, run_id, **kwargs):
        self._fail("step", run_id, error)

    @_guard
    def on_llm_error(self, error, *, run_id, **kwargs):
        self._fail("model", run_id, error)

    @_guard
    def on_tool_error(self, error, *, run_id, **kwargs):
        self._fail("tool", run_id, error)
