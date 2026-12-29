"""Show an explicit synthetic time shift using only the two local Agent fixtures."""
import json
import subprocess
from contextlib import contextmanager
from time import time_ns

import psycopg
from pg_scratch import database
from seikotrace import analyze_spend
from seikotrace.postgres import PostgresStore

HOUR = 3_600_000


@contextmanager
def spend_demo(records, agents):
    """Copy equal-size cohorts to a fresh database. Keep the actual load test untouched."""
    by_id = {row["run"]["traceId"]: row for row in records}
    start = (time_ns() // 1_000_000 // HOUR) * HOUR
    schedule = [8, 12, 16, 20, 24, 20, 16, 12]
    assert sum(schedule) == 128
    with database() as name:
        store = PostgresStore(lambda: psycopg.connect(dbname=name, options="-c statement_timeout=10000"),
                              tenant="demo", app="support", environment="demo", name="answer")
        for agent, offset in (("typescript", 21), ("python", 10)):
            cohort = []
            ids = iter(agents[agent])
            for slot, count in enumerate(schedule):
                for index in range(count):
                    item = by_id[next(ids)]
                    started = start - (offset - slot) * HOUR + (index + 1) * 60_000
                    cohort.append({**item, "run": {**item["run"], "startedAt": started}})
            assert store.append_many(cohort) == 128
        yield store


def check_spend(trend, detail):
    source = trend["source"]
    summary = {key: trend[key] for key in ("scope", "buckets")}
    insight = analyze_spend(summary, start_ms=source["from"], end_ms=source["until"], step_ms=HOUR)
    assert (insight["status"], insight["driver"], insight["signal"]) == ("increase", "unit", "input")
    assert insight["before"]["runs"] == insight["after"]["runs"] == 128
    assert round(insight["before"]["costUsd"], 10) == 0.01536
    assert round(insight["after"]["costUsd"], 10) == 0.03584
    assert len(detail(insight["evidenceFrom"], insight["evidenceFrom"] + HOUR)) == 24
    # Resolve the package in the standalone application, not the source tree.
    code = """
      import {readFileSync} from 'node:fs';
      import {analyzeSpend} from 'seikotrace';
      const {summary,query}=JSON.parse(readFileSync(0,'utf8'));
      console.log(JSON.stringify(analyzeSpend(summary,query)));
    """
    query = {"from": source["from"], "until": source["until"], "step": HOUR}
    actual = subprocess.run(["node", "--input-type=module", "-e", code],
                            input=json.dumps(dict(query=query, summary=summary)), text=True,
                            stdout=subprocess.PIPE, check=True, timeout=15)
    assert json.loads(actual.stdout) == insight
    print("Simulated timeline · same volume · estimated USD 0.01536 → 0.03584 · "
          "input tokens/call 20 → 50 · peak 24 runs", flush=True)
