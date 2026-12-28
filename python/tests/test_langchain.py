"""Exercise framework callbacks without credentials, HTTP or model downloads."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from importlib.util import find_spec
import json
import unittest
from uuid import uuid4

from seikotrace import create_tracer

if find_spec("langchain_core"):
    from langchain_core.caches import InMemoryCache
    from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
    from langchain_core.messages import AIMessage, ToolMessage
    from langchain_core.outputs import Generation, LLMResult
    from langchain_core.runnables import RunnableLambda
    from langchain_core.tools import tool


def choice(n, **extra):
    return {"message": {"usage_metadata": {"input_tokens": n, "output_tokens": 2, **extra}}}


@unittest.skipUnless(find_spec("langchain_core"), "requires the langchain extra")
class LangChainTests(unittest.TestCase):
    def setUp(self):
        self.tracer = create_tracer(app="demo")

    def test_cached_generation_cannot_be_priced_twice(self):
        model = FakeMessagesListChatModel(cache=InMemoryCache(), responses=[AIMessage(
            content="ok", usage_metadata=dict(input_tokens=10, output_tokens=2, total_tokens=12))])
        with self.tracer.run("diag") as run:
            cb = run.langchain(provider="demo", model="mini")
            for _ in range(2):
                model.invoke("identical", config={"callbacks": [cb]})
        first, second = run.record["run"]["spans"]
        self.assertEqual(first["usage"]["input"], 10)
        self.assertNotIn("usage", second)
        self.assertEqual(run.record["run"]["dropped"], 1)
        self.assertNotIn("localHits", run.record["flow"])

    def test_plain_tool_return_needs_no_external_id(self):
        @tool
        def locate() -> str:
            """Test standalone tool output."""
            return "城市"
        with self.tracer.run("diag") as run:
            locate.invoke({}, config={"callbacks": [run.langchain(provider="demo", model="mini")]})
        self.assertEqual(run.record["run"]["spans"][0]["outputBytes"], 6)
        self.assertEqual(run.record["flow"]["dropped"], 0)
        self.assertFalse(run.record["flow"]["sources"])

    def test_real_runnable_and_tool(self):
        @tool
        def lookup(value: str) -> str:
            """Look up a value."""
            return "你好A"

        model = FakeMessagesListChatModel(responses=[AIMessage(
            content="private answer",
            usage_metadata={"input_tokens": 5, "output_tokens": 2, "total_tokens": 7,
                            "input_token_details": {"cache_read": 3}},
        )])

        def pipeline(value, config):
            message = lookup.invoke({"type": "tool_call", "name": "lookup",
                                     "args": {"value": value}, "id": "private-ref"}, config)
            return model.invoke([message], config)

        with self.tracer.run("diag") as run:
            cb = run.langchain(provider="demo", model="mini")
            answer = RunnableLambda(pipeline).invoke(
                "private input", {"callbacks": [cb], "run_name": "private-label"}
            )
            self.assertEqual(answer.content, "private answer")
        root, tool_span, model_span = run.record["run"]["spans"]
        self.assertEqual(root["name"], "langchain.chain")
        self.assertEqual([tool_span["parentId"], model_span["parentId"]], [root["id"]] * 2)
        self.assertEqual((tool_span["name"], tool_span["outputBytes"]), ("lookup", 7))
        self.assertEqual(model_span["usage"], {"input": 5, "output": 2, "cached": 3})
        source, = run.record["flow"]["sources"]
        self.assertEqual((source["preparedCopies"], source["sentCopies"]), (1, 0))
        self.assertNotIn("private", json.dumps(run.record))
        self.assertNotIn("你好", str(run.record))

    def test_usage_precedence_batch_and_local_cache(self):
        a = choice(8, input_token_details={"cache_read": 3}, output_token_details={"reasoning": 1})
        b = choice(2)
        summary = {"prompt_tokens": 8, "completion_tokens": 2,
                   "prompt_tokens_details": {"cached_tokens": 3},
                   "completion_tokens_details": {"reasoning_tokens": 1}}
        full = {"input": 8, "output": 2, "cached": 3, "reasoning": 1}
        flattened = LLMResult(generations=[[Generation(text="x")], [Generation(text="y")]],
                              llm_output={"usage": summary}).flatten()
        cases = [
            ({"generations": [[a, a]], "llm_output": {"token_usage": summary}}, full),
            ({"generations": [[a, a], [b]]}, {"input": 10, "output": 4}),
            ({"generations": [[a], [{}]]}, None),
            ({"generations": [[a, choice(8, input_token_details={"cache_read": 2})]],
              "llm_output": {"token_usage": summary}}, {"input": 8, "output": 2, "reasoning": 1}),
            ({"usage": {**summary, "prompt_cache_hit_tokens": None}},
             {"input": 8, "output": 2, "reasoning": 1}),
            ({"usage": {"input_tokens": 9, "completion_tokens": 2}}, None),
            ({"usage": {"input_tokens": True, "output_tokens": 2}}, None),
            ({"usage": {"total_tokens": 10}}, None),
            (flattened[0], full), (flattened[1], None),
            ({"generations": [[a]], "llm_output": {"usage": {**summary, "prompt_tokens": 9}}}, full),
        ]
        with self.tracer.run("diag") as run:
            cb = run.langchain(provider="demo", model="mini")
            for result, _ in cases:
                key = uuid4()
                cb.on_llm_start({}, [], run_id=key)
                cb.on_llm_end(result, run_id=key, cached="true")
            cb.on_llm_start({}, [], run_id="local")
            cb.on_llm_end(flattened[0], run_id="local", cached=True)
        self.assertEqual([s.get("usage") for s in run.record["run"]["spans"]],
                         [usage for _, usage in cases] + [{"input": 0, "output": 0}])
        self.assertEqual(run.record["run"]["dropped"], 1)
        self.assertEqual(run.record["flow"]["localHits"], 1)

    def test_handled_tool_errors_and_ambiguous_content(self):
        ok = ToolMessage(content=[{"type": "text", "text": "private"}, "A"],
                         tool_call_id="private-ok", artifact="private-artifact")
        failed = ToolMessage(content="private failure", status="error", tool_call_id="private-fail")
        mixed = ToolMessage(content=["private", {"type": "image", "text": "private"}],
                            tool_call_id="private-mixed")
        changed = ok.model_copy(update={"content": "edited"})
        with self.tracer.run("diag") as run:
            cb = run.langchain(provider="demo", model="mini")
            for message in [ok, failed, mixed]:
                key = uuid4()
                cb.on_tool_start({"name": "lookup"}, "private args", run_id=key)
                cb.on_tool_end(message, run_id=key)
            cb.on_chat_model_start({}, [[ok, ok, failed, mixed, changed]], run_id="private-model")
            cb.on_llm_error(asyncio.CancelledError("private"), run_id="private-model")
        first, second, third, model = run.record["run"]["spans"]
        self.assertEqual((first["status"], second["status"], model["status"]),
                         ("ok", "error", "canceled"))
        self.assertNotIn("outputBytes", third)
        source, = run.record["flow"]["sources"]
        self.assertEqual((source["preparedCopies"], source["preparedRequests"]), (2, 1))
        self.assertEqual(run.record["flow"]["events"][0]["unknown"], 3)
        self.assertNotIn("private", str(run.record))

    def test_concurrency_duplicates_and_switching_models(self):
        with self.tracer.run("diag") as run:
            cb = run.langchain(provider="demo", model="mini")
            root = uuid4()
            cb.on_chain_start(None, {}, run_id=root, name="LangGraph")
            cb.on_llm_start({}, [], run_id="private", parent_run_id=root)
            cb.on_llm_start({}, [], run_id="private", parent_run_id=root)
            cb.on_llm_end({}, run_id="private")
            cb.on_llm_start({}, [], run_id="retry", parent_run_id=root,
                            metadata={"ls_provider": "FakeModel"}, invocation_params={"model": "large"})
            cb.on_tool_error(ValueError("private"), run_id="retry")
            cb.on_llm_error(ValueError("private"), run_id="retry")
            cb.on_llm_start({}, [], run_id="retry")
            cb.on_llm_end({}, run_id="retry")
            self.assertNotIn("private", repr((cb._active, cb._finished)))

            def worker(key):
                cb.on_llm_start({}, [], run_id=key, parent_run_id=root,
                                metadata={"ls_provider": "other", "ls_model_name": "v2"})
                cb.on_llm_end({"generations": [[choice(3)]]}, run_id=key)
                cb.on_llm_error(ValueError("private late error"), run_id=key)

            with ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(worker, [uuid4() for _ in range(24)]))
            cb.on_chain_end({}, run_id=root)
        graph, duplicate, failed, *workers = run.record["run"]["spans"]
        self.assertEqual(run.record["run"]["dropped"], 3)
        self.assertEqual((duplicate["status"], failed["status"]), ("unknown", "error"))
        self.assertEqual((failed["provider"], failed["model"]), ("demo", "large"))
        self.assertEqual(len(workers), 24)
        for span in workers:
            self.assertEqual((span["provider"], span["model"], span["status"]), ("other", "v2", "ok"))
            self.assertEqual(span["parentId"], graph["id"])
        before = json.dumps(run.record)
        cb.on_chain_error(ValueError("private"), run_id=root)
        cb.on_llm_start({}, [], run_id=uuid4())
        self.assertEqual(json.dumps(run.record), before)

    def test_failure_propagates_without_recording_exception_text(self):
        def fail(value):
            raise ValueError("private failure")

        with self.assertRaisesRegex(ValueError, "private failure"):
            with self.tracer.run("diag") as run:
                cb = run.langchain(provider="demo", model="mini")
                RunnableLambda(fail).invoke("private", {"callbacks": [cb]})
        self.assertEqual(run.record["run"]["spans"][0]["status"], "error")
        self.assertEqual(run.record["run"]["status"], "error")
        self.assertNotIn("private", str(run.record))
