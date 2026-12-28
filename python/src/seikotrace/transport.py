"""HTTPX event hooks for Chat Completions and Responses requests."""

import asyncio
import json
from threading import Lock, get_ident
from weakref import WeakKeyDictionary

from .content import plain_text


_MAX_BODY = 4 * 1024 * 1024


def _inspect(request, chat):
    # Request.content exposes buffered bytes only. Request.read() / aread()
    # would consume a stream, changing what the application sends.
    try:
        body = request.content
        if not isinstance(body, bytes) or len(body) > _MAX_BODY:
            return None, 0
        payload = json.loads(body.decode("utf-8"))
    except Exception:
        # Includes httpx.RequestNotRead for streams and malformed JSON.
        return None, 0
    if not isinstance(payload, dict):
        return None, 0
    entries = payload.get("messages" if chat else "input")
    if not chat and isinstance(entries, str):
        return [], 0
    if not isinstance(entries, list):
        return None, 0

    items, unknown = [], 0
    for item in entries:
        if not isinstance(item, dict):
            continue
        if chat:
            if item.get("role") != "tool":
                continue
            ref, text = item.get("tool_call_id"), plain_text(item.get("content"))
        else:
            if item.get("type") != "function_call_output":
                continue
            ref, text = item.get("call_id"), plain_text(item.get("output"))
        if isinstance(ref, str) and text is not None:
            items.append((ref, text))
            if len(items) > 256:
                return None, 0
        else:
            unknown += 1
    return items, unknown


def httpx_hooks(run, *, asynchronous=False):
    """Create per-run hooks. A transport exception leaves the attempt unconfirmed."""
    pending = WeakKeyDictionary()
    lock = Lock()

    def owner():
        # The same request instance may be sent by concurrent tasks.
        if asynchronous:
            try:
                return id(asyncio.current_task())
            except RuntimeError:  # non-asyncio backend
                pass
        return get_ident()

    def on_request(request):
        try:
            if request.method != "POST":
                return
            path = request.url.path.removesuffix("/")
            chat = path.endswith("/chat/completions")
            if not chat and not path.endswith("/responses"):
                return
            ticket = run.dispatch(*_inspect(request, chat))
            if ticket is not None:
                with lock:
                    pending.setdefault(request, {})[owner()] = ticket
        except Exception:
            run.drop()

    def on_response(response):
        try:
            with lock:
                ticket = pending.get(response.request, {}).pop(owner(), None)
            if ticket is not None:
                run.returned(ticket, response.status_code)
        except Exception:
            run.drop()

    async def async_request(request):
        on_request(request)

    async def async_response(response):
        on_response(response)

    if asynchronous:
        return {"request": [async_request], "response": [async_response]}
    return {"request": [on_request], "response": [on_response]}
