"""HTTPX integration tests. No sockets, credentials or LangChain required."""

import asyncio
from importlib.util import find_spec
import json
import unittest

from seikotrace import create_tracer, parse_context_record

if find_spec("httpx"):
    import httpx


_CHAT = "https://test.invalid/v1/chat/completions"
_RESPONSES = "https://test.invalid/v1/responses"
_REF = "private-id"
_TEXT = "中文 private"
_TOOL = {"role": "tool", "tool_call_id": _REF, "content": _TEXT}


def capture_tool(run):
    span = run.start("tool", "lookup")
    run.tool_output(span, _REF, _TEXT)
    run.end(span, "ok")


@unittest.skipUnless(find_spec("httpx"), "requires httpx")
class TransportTests(unittest.TestCase):
    def test_retry_marks_run_incomplete_even_after_success(self):
        from seikotrace import summarize
        replies = iter([429, 200])
        transport = httpx.MockTransport(lambda req: httpx.Response(next(replies)))
        with create_tracer(app="demo").run("job") as run:
            with run.model("chat", provider="demo", model="mini") as model:
                with httpx.Client(event_hooks=run.httpx_hooks(), trust_env=False,
                                  transport=transport) as client:
                    for _ in range(2):
                        client.post(_CHAT, json={"messages": []})
                model.set_usage(input=3, output=1)
            run.set_status("ok")
        record = run.record
        rates = [dict(provider="demo", model="mini", input=1, cached=1, output=2)]
        report = summarize([record["run"]], rates)
        self.assertEqual(record["flow"]["transport"], dict(attempts=2, returned=2, errors=1))
        self.assertEqual(report["coverage"], "partial")
        self.assertIsNone(report["perSuccessUsd"])

    def test_exact_matches_on_both_routes_without_reading_response(self):
        sent = []

        def respond(request):
            sent.append(json.loads(request.content))
            status = 200 if len(sent) == 1 else 429
            return httpx.Response(status, stream=httpx.ByteStream(b"private response"))

        chat = {"messages": [_TOOL, _TOOL, {**_TOOL, "content": "edited"},
                            {"role": "user", "content": _TEXT}]}
        item = {"type": "function_call_output", "call_id": _REF,
                "output": [{"type": "input_text", "text": _TEXT}]}
        responses = {"input": [item, {**item, "output": [_TEXT, {"type": "image"}]},
                               {"type": "function_call_output", "output": _TEXT}]}
        with create_tracer(app="demo").run("diag") as run:
            capture_tool(run)
            with httpx.Client(event_hooks=run.httpx_hooks(), trust_env=False,
                              transport=httpx.MockTransport(respond)) as client:
                with client.stream("POST", _CHAT + "?private", json=chat,
                                   headers={"X-Private": "private header"}) as response:
                    self.assertFalse(response.is_stream_consumed)
                    self.assertEqual(response.read(), b"private response")
                self.assertEqual(client.post(_RESPONSES + "/", json=responses).status_code, 429)
        self.assertEqual(sent, [chat, responses])
        flow = parse_context_record(run.record)["flow"]
        self.assertEqual(flow["transport"], {"attempts": 2, "returned": 2, "errors": 1})
        source, = flow["sources"]
        self.assertEqual((source["sentCopies"], source["sentRequests"]), (3, 2))
        self.assertEqual(source["sentBytes"], len(_TEXT.encode()) * 3)
        self.assertEqual([(e["httpStatus"], e["unknown"]) for e in flow["events"]], [(200, 1), (429, 2)])
        self.assertNotIn("private", str(run.record))

    def test_opaque_streams_retries_and_unrelated_requests(self):
        streamed = []
        error = httpx.ConnectError("private offline")

        def body():
            streamed.append(True)
            yield b'{"messages":[]}'

        def respond(request):
            if request.url.path.endswith("/responses") and request.content == b'{"input":[]}':
                raise error
            return httpx.Response(200)

        with create_tracer(app="demo").run("diag") as run:
            hooks = run.httpx_hooks()
            before_send = []
            hooks["request"].append(lambda request: before_send.append(bool(streamed)))
            with httpx.Client(event_hooks=hooks, trust_env=False,
                              transport=httpx.MockTransport(respond)) as client:
                client.post(_CHAT, content=body())
                self.assertEqual(before_send, [False])
                self.assertEqual(streamed, [True])
                client.get(_CHAT)
                client.post(_RESPONSES + "/other", json={"input": []})
                client.post(_CHAT, content=b"invalid")
                client.post(_CHAT, content=b'{"messages":[]}' + b" " * (4 * 1024 * 1024))
                with self.assertRaises(httpx.ConnectError) as raised:
                    client.post(_RESPONSES, content=b'{"input":[]}')
                self.assertIs(raised.exception, error)
                client.post(_RESPONSES, json={"input": "private retry"})
        flow = parse_context_record(run.record)["flow"]
        self.assertEqual(flow["transport"], {"attempts": 5, "returned": 4, "errors": 0})
        event, = flow["events"]
        self.assertEqual(event["requestIndex"], 5)
        self.assertEqual(flow["dropped"], 4)
        self.assertNotIn("private", str(run.record))

    def test_async_out_of_order_dispatch_and_return(self):
        async def send():
            started, release = asyncio.Event(), asyncio.Event()

            async def respond(request):
                if not started.is_set():
                    started.set()
                    await release.wait()
                    return httpx.Response(200)
                return httpx.Response(503)

            with create_tracer(app="demo").run("diag") as run:
                hooks = run.httpx_hooks(asynchronous=True)
                async with httpx.AsyncClient(event_hooks=hooks, trust_env=False,
                                             transport=httpx.MockTransport(respond)) as client:
                    payload = {"messages": [_TOOL]}
                    first = asyncio.create_task(client.post(_CHAT, json=payload))
                    await started.wait()
                    capture_tool(run)
                    second = await client.post(_CHAT, json=payload)
                    self.assertEqual(second.status_code, 503)
                    release.set()
                    self.assertEqual((await first).status_code, 200)
            return run.record

        flow = parse_context_record(asyncio.run(send()))["flow"]
        self.assertEqual(flow["sources"][0]["sentCopies"], 1)
        events = {e["requestIndex"]: (e["httpStatus"], e["unknown"]) for e in flow["events"]}
        self.assertEqual(events, {1: (200, 1), 2: (503, 0)})

    def test_concurrent_reuse_of_one_request_object(self):
        async def send():
            started = asyncio.Event()
            release = asyncio.Event()

            async def respond(request):
                if not started.is_set():
                    started.set()
                    await release.wait()
                    return httpx.Response(503)
                release.set()
                return httpx.Response(200)

            with create_tracer(app="demo").run("diag") as run:
                async with httpx.AsyncClient(transport=httpx.MockTransport(respond), trust_env=False,
                                             event_hooks=run.httpx_hooks(asynchronous=True)) as client:
                    req = client.build_request("POST", _CHAT, json={"messages": []})
                    first = asyncio.create_task(client.send(req))
                    await started.wait()
                    await client.send(req)
                    await first
            return run.record["flow"]

        flow = asyncio.run(send())
        self.assertEqual({e["requestIndex"]: e["httpStatus"] for e in flow["events"]}, {1: 503, 2: 200})
        self.assertEqual(flow["dropped"], 0)

    def test_response_after_close_cannot_mutate_record(self):
        request = httpx.Request("POST", _CHAT, json={"messages": []})
        with create_tracer(app="demo").run("diag") as run:
            hooks = run.httpx_hooks()
            hooks["request"][0](request)
        before = json.dumps(run.record)
        hooks["response"][0](httpx.Response(200, request=request))
        self.assertEqual(json.dumps(run.record), before)
        self.assertEqual(run.record["flow"]["transport"]["returned"], 0)
        self.assertEqual(run.record["flow"]["dropped"], 1)
