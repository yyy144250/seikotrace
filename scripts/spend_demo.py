"""Show an explicit synthetic time shift using only the two local Agent fixtures."""
import json
import subprocess
from contextlib import contextmanager
from decimal import Decimal
from time import time_ns
from pathlib import Path

import psycopg
from pg_scratch import database
from seikotrace import analyze_spend, diagnose_cost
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
    # Read exactly the windows selected by the insight, not the whole database.
    windows = [insight[key] for key in ("before", "after")]
    groups = [detail(w["from"], w["until"]) for w in windows]
    rates = json.loads(Path("rates.json").read_text())
    report = diagnose_cost(*groups, rates)
    assert report["before"]["runs"] == report["after"]["runs"] == 128
    assert report["volumeUsd"] == 0 and report["unitUsd"] == 0.02048
    assert report["perRunDeltaUsd"] == 0.00016
    for dimension in ("models", "stages", "tokens"):
        assert sum(Decimal(str(row["deltaUsd"])) for row in report[dimension]) == Decimal("0.00016"), report[dimension]
    # Verify that the installed workbench can reconcile the actual HTTP detail
    # snapshots, including all bucket counts and the per-window price table.
    code = """
      import {readFileSync} from 'node:fs';
      import {loadDiagnosis,rollup} from './node_modules/seikotrace/dist/web/rollup.js';
      const {trend,rates,groups}=JSON.parse(readFileSync(0,'utf8'));
      const summary=rollup(trend,"24h");
      let i=0;
      const read=async range=>{
        const {from,until}=i===0?summary.insight.before:summary.insight.after;
        if(range.from!==from || range.until!==until) throw Error("wrong detail range");
        return {records:groups[i++],version:1,source:{window:"detail",from,until},rates,demo:true};
      };
      console.log(JSON.stringify(await loadDiagnosis(read,summary)));
    """
    actual = subprocess.run(["node", "--input-type=module", "-e", code],
                            input=json.dumps(dict(trend=trend, rates=rates, groups=groups)), text=True,
                            stdout=subprocess.PIPE, check=True, timeout=15)
    assert json.loads(actual.stdout) == report
    print("PostgreSQL matched both SDKs and the packaged workbench · 2 × 128 runs · "
          "USD +0.00016/run · issues", report["issues"], flush=True)
