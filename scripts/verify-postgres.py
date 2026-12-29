"""Exercise both independent, installed applications and their shared workbench."""
import argparse
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread

import psycopg
from pg_scratch import MIGRATION, database
from spend_demo import spend_demo, check_spend
from seikotrace.postgres import POSTGRES_SQL, PostgresStore
from seikotrace.ui import _Server, serve_workbench


@contextmanager
def viewer(store):
    # The server reads PostgreSQL, not an exported journal or a test callback.
    with _Server(read=store.read, summary=store.summary, rates="rates.json", demo=True) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            def fetch(suffix):
                with closing(HTTPConnection(server.host, timeout=10)) as client:
                    client.request("GET", "/api/snapshot" + suffix,
                                   headers={"Authorization": "Bearer " + server.token})
                    response = client.getresponse()
                    assert response.status == 200, response.status
                    return json.load(response)

            def detail(start, end):
                data = fetch(f"?from={start}&until={end}")
                assert data["version"] == 1
                return data["records"]

            yield fetch("?window=24h"), detail
        finally:
            server.shutdown()
            thread.join()


def verify_ui(store, expected_ids=None):
    with viewer(store) as (trend, detail):
        assert trend["version"] == 2 and "records" not in trend
        runs = []
        for b in trend["buckets"]:
            rows = detail(b["from"], b["until"])
            assert len(rows) == b["runs"]
            runs.extend(rows)
        totals = {key: sum(b[key] for b in trend["buckets"]) for key in
                  ("runs", "modelCalls", "ok", "error", "input", "output", "metered", "priced")}
        ids = {r["run"]["traceId"] for r in runs}
        assert len(runs) == len(ids)
        if expected_ids is not None:
            assert expected_ids == ids
            assert totals == dict(runs=640, modelCalls=1280, ok=640, error=0,
                                  input=33280, output=7680, metered=1280, priced=1280), totals
            amount = sum(row["costUsd"] for row in trend["buckets"])
            assert round(amount, 12) == 0.09728, amount
        else:
            assert len(ids) == 4
            assert totals == dict(runs=4, modelCalls=8, ok=3, error=1, input=240,
                                  output=50, metered=6, priced=6), totals
        print("PostgreSQL → HTTP → detail verified", totals, flush=True)
        return runs


def run_agents(env, load):
    commands = [[sys.executable, "-I", "agent.py"], ["node", "--experimental-strip-types", "agent.ts"]]
    if not load:
        for command in commands:
            subprocess.run(command, env=env, check=True, timeout=45)
        return None

    def run(command):
        result = subprocess.run([*command, "--load"], env=env, check=True, timeout=180,
                                stdout=subprocess.PIPE, text=True)
        return json.loads(result.stdout)

    by_agent = {}
    with ThreadPoolExecutor(max_workers=2) as workers:
        for result in workers.map(run, commands):
            traces = result.pop("ids")
            stats = result["stats"]
            assert stats["accepted"] == stats["delivered"] == len(traces)
            assert not any(stats[key] for key in ("pending", "overflow", "failed", "invalid", "archived", "timeouts"))
            by_agent[result["agent"]] = traces
            print(json.dumps(result), flush=True)
    assert len(set().union(*by_agent.values())) == 640
    return by_agent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ui", action="store_true", help="inspect the temporary database until Ctrl+C")
    parser.add_argument("--load", action="store_true", help="run both installed agents concurrently")
    parser.add_argument("--insights", action="store_true", help="show simulated before/after periods")
    args = parser.parse_args()
    assert POSTGRES_SQL.read_bytes() == MIGRATION.read_bytes() == Path(
        "node_modules/seikotrace/dist/postgres.sql").read_bytes()
    assert POSTGRES_SQL.resolve().is_relative_to(Path(sys.prefix).resolve())
    assert not Path("node_modules/seikotrace").is_symlink()
    Path("rates.json").write_text('[{"provider":"demo","model":"mini","input":2,"cached":2,"output":4}]')
    if args.load:
        subprocess.run([sys.executable, str(Path(__file__).with_name("check-export-recovery.py"))],
                       check=True, timeout=60)
        with database() as scratch:
            subprocess.run(["node", "check-concurrent.mjs"], env=dict(os.environ, PGDATABASE=scratch),
                           check=True, timeout=90)
    with database() as name:
        env = dict(os.environ, PGDATABASE=name)
        agents = run_agents(env, args.load or args.insights)

        def reader():
            return psycopg.connect(dbname=name, options="-c default_transaction_read_only=on -c statement_timeout=10000")

        store = PostgresStore(reader, tenant="demo", app="support", environment="demo", name="answer")
        records = verify_ui(store, set().union(*agents.values()) if agents else None)
        if args.ui and not agents:
            serve_workbench(store.read, summary=store.summary, rates="rates.json", demo=True)
    if agents:
        with spend_demo(records, agents) as demo:
            with viewer(demo) as (trend, detail):
                check_spend(trend, detail)
            if args.ui:
                serve_workbench(demo.read, summary=demo.summary, rates="rates.json", demo=True)


if __name__ == "__main__":
    main()
