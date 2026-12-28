"""Run a real LangGraph agent against a deterministic loopback model."""

import asyncio
import json
import threading
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition
from langchain_core.runnables import RunnableConfig
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, ToolMessage, convert_to_openai_messages
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langchain_core.utils.function_calling import convert_to_openai_tool

from seikotrace import create_tracer


MODES = ("baseline", "optimized", "clipped")
tracer = create_tracer(
    app="langgraph-agent", environment="demo", tool_fields={"search_tickets": ["tickets"]}
)


def encode(data):
    return json.dumps(data, ensure_ascii=False, separators=(",", ":"))


def ticket_tools(mode):
    @tool
    async def search_tickets(service: str) -> str:
        """Find open tickets for a service, with lower numbers denoting higher priority."""
        if service != "checkout":
            raise ValueError("unknown service")
        tickets = [
            {"id": f"C-{i}", "priority": 3, "queue": "ui", "region": "us"}
            for i in range(120)
        ]
        tickets.insert(15, {"id": "P-7", "priority": 1, "queue": "payments", "region": "eu"})
        if mode == "baseline":
            return encode({"tickets": tickets})
        urgent = min(tickets, key=lambda item: item["priority"])
        if mode == "clipped":
            urgent.pop("region")
        return encode({"urgent": urgent})

    @tool
    async def lookup_owner(queue: str) -> str:
        """Return the on-call contacts for this queue by region."""
        contacts = {"payments": {"eu": "Ada", "us": "Lin"}, "ui": {"us": "Sam"}}
        return encode(contacts[queue])

    return [search_tickets, lookup_owner]


def decide(messages):
    # The server routes using the ticket data. It never sees the optimization mode.
    replies = [json.loads(m["content"]) for m in messages if m["role"] == "tool"]
    if not replies:
        return call("search_tickets", service=messages[0]["content"].split()[0])
    result = replies[0]
    ticket = (min(result["tickets"], key=lambda item: item["priority"])
              if "tickets" in result else result["urgent"])
    if len(replies) == 1:
        return call("lookup_owner", queue=ticket["queue"])
    contact = replies[1].get(ticket.get("region"), "unassigned")
    return {"content": f"{ticket['id']} -> {contact}"}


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
    client: httpx.AsyncClient

    @property
    def _llm_type(self):
        return "demo"

    def _get_ls_params(self, **kwargs):
        return {"ls_provider": "demo", "ls_model_name": "mini", "ls_model_type": "chat"}

    def bind_tools(self, tools, **kwargs):
        return self.bind(tools=[convert_to_openai_tool(t) for t in tools])

    def _generate(self, messages, **kwargs):
        raise NotImplementedError("Use ainvoke for this async example")

    async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
        body = {"model": "mini", "messages": convert_to_openai_messages(messages),
                "tools": kwargs["tools"]}
        response = await self.client.post("/v1/chat/completions", json=body)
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
    for tool_name, pair, copies in [("search_tickets", first, 2), ("lookup_owner", second, 1)]:
        source = sources[tool_name]
        assert source["sentCopies"] == source["sentRequests"] == copies
        assert source["sentBytes"] == len(pair[1].encode()) * copies
    models = [s for s in record["run"]["spans"] if s["kind"] == "model"]
    for span, (_, usage) in zip(models, received, strict=True):
        assert span["usage"]["input"] == usage["prompt_tokens"]
        assert span["usage"]["output"] == usage["completion_tokens"]


def ticket_graph(client, mode):
    tools = ticket_tools(mode)
    model = LocalChat(client=client).bind_tools(tools)

    async def triage(state: MessagesState, config: RunnableConfig):
        reply = await model.ainvoke(state["messages"], config=config)
        return {"messages": [reply]}

    graph = StateGraph(MessagesState)
    graph.add_node("triage", triage)
    graph.add_node("tools", ToolNode(tools))
    graph.add_edge(START, "triage")
    graph.add_conditional_edges("triage", tools_condition)
    graph.add_edge("tools", "triage")
    return graph.compile()


async def run_async_case(mode: str) -> dict:
    if mode not in MODES:
        raise ValueError(mode)

    with local_model() as (url, received), tracer.run("diagnose") as run:
        callback = run.langchain(provider="demo", model="mini")
        async with httpx.AsyncClient(
            base_url=url, trust_env=False, event_hooks=run.httpx_hooks(asynchronous=True)
        ) as client:
            state = await ticket_graph(client, mode).ainvoke(
                {"messages": [("user", "checkout 最紧急的工单该派给哪位地区值班员？")]},
                config={"callbacks": [callback]},
            )
        messages = state["messages"]
        correct = messages[-1].content == "P-7 -> Ada"
        run.set_status("ok" if correct else "error")

    assert correct == (mode != "clipped")
    check_receipts(messages, received, run.record)
    return run.record


def run_case(mode: str) -> dict:
    return asyncio.run(run_async_case(mode))


if __name__ == "__main__":
    print(encode({mode: run_case(mode) for mode in MODES}))
