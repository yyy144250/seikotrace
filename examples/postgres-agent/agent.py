"""A local LangChain support agent writing to an explicitly selected demo database.

Install the SeikoTrace wheel, langchain==1.7.1, langchain-core==1.9.7,
httpx==0.29.0 and psycopg[binary]==3.3.11. Apply POSTGRES_SQL separately.
Set PGHOST to a Unix socket directory, PGPORT, PGUSER and PGDATABASE to the
example's cluster (database seikotrace_test_ followed by 16 lowercase hex digits).
Run one copy at a time against the disposable cluster. Each invocation adds
three traces. Model decisions, token counts and prices are simulated.
"""

import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor
from threading import Lock
from pathlib import Path
from time import monotonic, time_ns

import httpx
import psycopg
from langchain.agents import create_agent
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, ToolMessage, convert_to_openai_messages
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool
from langsmith import tracing_context

from seikotrace import BatchExporter, create_tracer
from seikotrace.postgres import PostgresStore


SCOPE = dict(app="support", environment="demo", name="answer")
RATES = [dict(provider="demo", model="mini", input=2, cached=2, output=4)]
EXPECTED = dict(runs=3, ok=2, error=1, canceled=0, unknown=0, dropped=0, modelCalls=6,
                metered=4, priced=4, input=200, output=40, cached=32, cacheReports=4)


def demo_store():
    host, port, user, database = (os.getenv(key, "") for key in ("PGHOST", "PGPORT", "PGUSER", "PGDATABASE"))
    if (not Path(host).is_absolute() or "," in host or not re.fullmatch("[1-9][0-9]{0,4}", port)
            or int(port) > 65535 or not user or not re.fullmatch("seikotrace_test_[a-f0-9]{16}", database)
            or os.getenv("PGHOSTADDR") or os.getenv("PGSERVICE")
            or not (Path(host) / f".s.PGSQL.{port}").is_socket()):
        raise SystemExit("Set PGHOST (local socket directory), PGPORT, PGUSER and PGDATABASE for the demo.")

    def connect():
        return psycopg.connect(host=host, port=port, user=user, dbname=database,
                               connect_timeout=3, options="-c statement_timeout=5000")

    return PostgresStore(connect, tenant="demo", **SCOPE)


@tool
def lookup_queue(topic: str) -> str:
    """Find the team responsible for a support topic."""
    return {"refund": "billing", "login": "identity"}.get(topic, "unassigned")


def local_reply(request):
    # MockTransport delivers the actual serialized request to this in-process handler.
    messages = json.loads(request.content)["messages"]
    topic = messages[0]["content"]
    if messages[-1]["role"] == "tool":
        reply = dict(content=messages[-1]["content"])
        tokens = 60
    else:
        reply = dict(content="", tool_calls=[dict(id="route", name="lookup_queue", args=dict(topic=topic))])
        tokens = 40
    if topic != "login":
        reply["usage_metadata"] = dict(input_tokens=tokens, output_tokens=10, total_tokens=tokens + 10,
                                       input_token_details=dict(cache_read=8))
    return httpx.Response(200, json=reply)


class LocalChat(BaseChatModel):
    client: httpx.Client

    @property
    def _llm_type(self):
        return "demo"

    def _get_ls_params(self, **kwargs):
        return dict(ls_provider="demo", ls_model_name="mini", ls_model_type="chat")

    def bind_tools(self, tools, **kwargs):
        return self.bind()

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        response = self.client.post("/v1/chat/completions", json={
            "model": "mini", "messages": convert_to_openai_messages(messages),
        })
        answer = AIMessage(**response.raise_for_status().json())
        return ChatResult(generations=[ChatGeneration(message=answer)])


def answer(tracer, topic):
    with tracer.run("answer") as run, httpx.Client(
        base_url="https://demo.invalid", transport=httpx.MockTransport(local_reply),
        trust_env=False, event_hooks=run.httpx_hooks(),
    ) as client:
        agent = create_agent(LocalChat(client=client), tools=[lookup_queue])
        state = agent.invoke({"messages": [("user", topic)]}, config={
            "callbacks": [run.langchain(provider="demo", model="mini")],
        })
        messages = state["messages"]
        # The tool can succeed while the business request remains unresolved.
        run.set_status("error" if messages[-1].content == "unassigned" else "ok")

    record = run.record
    flow = record["flow"]
    if (not isinstance(messages[-2], ToolMessage) or messages[-2].content != messages[-1].content
            or flow["transport"] != dict(attempts=2, returned=2, errors=0) or flow["dropped"]
            or len(flow["sources"]) != 1 or flow["sources"][0]["sentCopies"] != 1):
        raise RuntimeError("Expected one tool round trip per support request")
    return record


def totals(store, window):
    result = store.summary(**window, step_ms=300_000, rates=RATES)
    if result["scope"] != SCOPE:
        raise RuntimeError("Unexpected summary scope")
    buckets = result["buckets"]
    counts = {key: sum(row[key] for row in buckets) for key in EXPECTED}
    counts["costUsd"] = sum(row["costUsd"] or 0 for row in buckets)
    return counts


def load():
    store = demo_store()
    active = peak = batches = 0
    lock = Lock()

    def write(rows):
        nonlocal batches
        batches += 1
        return store.append_many(rows)

    exporter = BatchExporter(write, batch_size=16, interval_ms=200)
    tracer = create_tracer(app="support", environment="demo", on_run_end=exporter.on_run_end)

    def invoke(_):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
        try:
            with tracing_context(enabled=False):
                return answer(tracer, "refund")["run"]["traceId"]
        finally:
            with lock:
                active -= 1

    start = monotonic()
    try:
        with ThreadPoolExecutor(max_workers=16) as workers:
            ids = list(workers.map(invoke, range(128)))
    finally:
        if not exporter.close(30_000):
            raise RuntimeError("Agent export timed out")
    stats = exporter.stats()
    if tracer.lost or stats["delivered"] != 128 or batches >= len(ids) or peak < 2:
        raise RuntimeError("Expected concurrent, batched exports")
    print(json.dumps(dict(agent="python", peak=peak, batches=batches, ids=ids, stats=stats,
                          elapsedMs=round((monotonic() - start) * 1000))))


def main():
    store = demo_store()
    tracer = create_tracer(app="support", environment="demo", on_run_end=store.append)
    # Keep exactly the same bounds for both snapshots, even across a bucket boundary.
    now = time_ns() // 1_000_000
    window = dict(start_ms=now - 86_400_000, end_ms=now + 60_000)
    before = totals(store, window)
    with tracing_context(enabled=False):
        records = [answer(tracer, topic) for topic in ("refund", "other", "login")]
    if tracer.lost:
        raise RuntimeError("Failed to persist an agent run")

    # Verify the original callback writes before testing an idempotent replay.
    runs = {item["run"]["traceId"]: item for item in records}
    starts = [item["run"]["startedAt"] for item in records]
    rows = store.read(start_ms=min(starts), end_ms=max(starts) + 1, limit=10_001)
    found = {row["run"]["traceId"]: row for row in rows if row["run"]["traceId"] in runs}
    if len(runs) != len(records) or found != runs:
        raise RuntimeError("Did not read back the three agent runs")
    replayed = store.append_many(records)
    after = totals(store, window)
    delta = {key: after[key] - before[key] for key in EXPECTED}
    cost = round(after["costUsd"] - before["costUsd"], 12)
    if replayed or delta != EXPECTED or cost != 0.00056:
        raise RuntimeError("Unexpected replay count or aggregate change")
    print(json.dumps(dict(before=before["runs"], after=after["runs"], delta=dict(delta, costUsd=cost),
                          replayed=replayed, lost=tracer.lost)))


if __name__ == "__main__":
    load() if sys.argv[1:] == ["--load"] else main()
