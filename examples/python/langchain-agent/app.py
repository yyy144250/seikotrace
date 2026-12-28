"""Run a real LangChain agent against a deterministic loopback model."""

import json
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
from langchain.agents import create_agent
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, ToolMessage, convert_to_openai_messages
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langchain_core.utils.function_calling import convert_to_openai_tool

from seikotrace import create_tracer


MODES = ("baseline", "optimized", "clipped")
tracer = create_tracer(
    app="langchain-agent", environment="demo", tool_fields={"read_bundle": ["modules"]}
)


def encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def bundle_tools(mode):
    @tool
    def read_bundle(build: str) -> str:
        """Find the largest increase in a build's module sizes."""
        if build != "web-42":
            raise ValueError("unknown build")
        modules = [
            {"path": f"ui/card-{i}.js", "added": i * 3, "owner": "ui"}
            for i in range(160)
        ]
        modules.insert(73, {"path": "charts/map.js", "added": 8400, "owner": "maps"})
        if mode == "baseline":
            return encode({"modules": modules})
        largest = max(modules, key=lambda item: item["added"])
        if mode == "clipped":
            largest.pop("owner")
        return encode({"largest": largest})

    @tool
    def read_budget(build: str) -> str:
        """Read the per-module increase limit in bytes for the given build."""
        return encode({"limit": {"web-42": 5000, "web-43": 10000}[build]})

    return [read_bundle, read_budget]


def decide(messages):
    # The server receives no mode flag or reference answer.
    build = messages[0]["content"].split()[0]
    replies = [json.loads(m["content"]) for m in messages if m["role"] == "tool"]
    if not replies:
        return call("read_bundle", build=build)
    if len(replies) == 1:
        return call("read_budget", build=build)
    report, budget = replies
    largest = (max(report["modules"], key=lambda item: item["added"])
               if "modules" in report else report["largest"])
    excess = largest["added"] - budget["limit"]
    if excess <= 0:
        return {"content": "within budget"}
    return {"content": f"{largest['path']} +{excess} B -> {largest.get('owner', 'unknown')}"}


def call(name, **args):
    function = {"name": name, "arguments": encode(args)}
    return {"content": "", "tool_calls": [
        {"type": "function", "id": "call_" + name, "function": function}
    ]}


@contextmanager
def local_model():
    received = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            if self.path != "/v1/chat/completions":
                self.send_error(404)
                return
            body = self.rfile.read(int(self.headers["Content-Length"]))
            messages = json.loads(body)["messages"]
            answer = {"role": "assistant", **decide(messages)}
            # Deterministic demo meter, not a provider tokenizer.
            prompt = (len(body) + 3) // 4
            completion = (len(encode(answer).encode()) + 3) // 4
            usage = {"prompt_tokens": prompt, "completion_tokens": completion,
                     "total_tokens": prompt + completion}
            tools = [(m["tool_call_id"], m["content"]) for m in messages if m["role"] == "tool"]
            received.append((tools, usage))
            response = encode({"choices": [{"message": answer}], "usage": usage}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}", received
        finally:
            server.shutdown()
            thread.join()


class LocalChat(BaseChatModel):
    client: httpx.Client

    @property
    def _llm_type(self):
        return "demo"

    def _get_ls_params(self, **kwargs):
        return {"ls_provider": "demo", "ls_model_name": "mini", "ls_model_type": "chat"}

    def bind_tools(self, tools, **kwargs):
        return self.bind(tools=[convert_to_openai_tool(t) for t in tools])

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        body = {"model": "mini", "messages": convert_to_openai_messages(messages),
                "tools": kwargs["tools"]}
        response = self.client.post("/v1/chat/completions", json=body)
        data = response.raise_for_status().json()
        message = data["choices"][0]["message"]
        usage = data["usage"]
        ai = AIMessage(
            content=message["content"],
            additional_kwargs={"tool_calls": message.get("tool_calls", [])},
            usage_metadata={"input_tokens": usage["prompt_tokens"],
                            "output_tokens": usage["completion_tokens"],
                            "total_tokens": usage["total_tokens"]},
        )
        return ChatResult(generations=[ChatGeneration(message=ai)])


def check_receipts(messages, received, record):
    # Compare actual request bodies with framework outputs before checking SDK counters.
    first, second = [(m.tool_call_id, m.content) for m in messages if isinstance(m, ToolMessage)]
    assert [tools for tools, _ in received] == [[], [first], [first, second]]
    flow = record["flow"]
    assert flow["transport"] == {"attempts": 3, "returned": 3, "errors": 0}
    assert flow["dropped"] == 0
    sources = {s["name"]: s for s in flow["sources"]}
    for tool_name, pair, copies in [("read_bundle", first, 2), ("read_budget", second, 1)]:
        source = sources[tool_name]
        assert source["sentCopies"] == source["sentRequests"] == copies
        assert source["sentBytes"] == len(pair[1].encode()) * copies
    models = [s for s in record["run"]["spans"] if s["kind"] == "model"]
    for span, (_, usage) in zip(models, received, strict=True):
        assert span["usage"]["input"] == usage["prompt_tokens"]
        assert span["usage"]["output"] == usage["completion_tokens"]


def run_case(mode: str) -> dict:
    if mode not in MODES:
        raise ValueError(mode)

    with local_model() as (url, received), tracer.run("diagnose") as run:
        callback = run.langchain(provider="demo", model="mini")
        with httpx.Client(base_url=url, trust_env=False, event_hooks=run.httpx_hooks()) as client:
            agent = create_agent(LocalChat(client=client), tools=bundle_tools(mode))
            state = agent.invoke(
                {"messages": [("user", "web-42 哪个模块增量最大，超标多少，归谁处理？")]},
                config={"callbacks": [callback]},
            )
        messages = state["messages"]
        correct = messages[-1].content == "charts/map.js +3400 B -> maps"
        run.set_status("ok" if correct else "error")

    assert correct == (mode != "clipped")
    check_receipts(messages, received, run.record)
    return run.record


if __name__ == "__main__":
    print(encode({mode: run_case(mode) for mode in MODES}))
