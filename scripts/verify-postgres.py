"""Exercise both independent, installed applications and their shared workbench."""
import argparse
import json
import os
import subprocess
import sys
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from threading import Thread

import psycopg
from pg_scratch import MIGRATION, database
from seikotrace.postgres import POSTGRES_SQL, PostgresStore
from seikotrace.ui import _Server, serve_workbench


def verify_ui(store):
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

            trend = fetch("?window=24h")
            assert trend["version"] == 2 and "records" not in trend
            runs = []
            for b in trend["buckets"]:
                data = fetch(f"?from={b['from']}&until={b['until']}")
                assert data["version"] == 1 and len(data["records"]) == b["runs"]
                runs.extend(data["records"])
            totals = {key: sum(b[key] for b in trend["buckets"]) for key in
                      ("runs", "modelCalls", "ok", "error", "input", "output", "metered", "priced")}
            assert len({r["run"]["traceId"] for r in runs}) == 4
            assert totals == dict(runs=4, modelCalls=8, ok=3, error=1, input=240,
                                  output=50, metered=6, priced=6), totals
            print("PostgreSQL → HTTP → detail verified", totals, flush=True)
        finally:
            server.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ui", action="store_true", help="inspect the temporary database until Ctrl+C")
    args = parser.parse_args()
    assert POSTGRES_SQL.read_bytes() == MIGRATION.read_bytes() == Path(
        "node_modules/seikotrace/dist/postgres.sql").read_bytes()
    assert POSTGRES_SQL.resolve().is_relative_to(Path(sys.prefix).resolve())
    assert not Path("node_modules/seikotrace").is_symlink()
    Path("rates.json").write_text('[{"provider":"demo","model":"mini","input":2,"cached":2,"output":4}]')
    with database() as name:
        env = dict(os.environ, PGDATABASE=name)
        subprocess.run([sys.executable, "-I", "agent.py"], env=env, check=True, timeout=45)
        subprocess.run(["node", "--experimental-strip-types", "agent.ts"], env=env, check=True, timeout=45)

        def reader():
            return psycopg.connect(dbname=name, options="-c default_transaction_read_only=on -c statement_timeout=10000")

        store = PostgresStore(reader, tenant="demo", app="support", environment="demo", name="answer")
        verify_ui(store)
        if args.ui:
            serve_workbench(store.read, summary=store.summary, rates="rates.json", demo=True)


if __name__ == "__main__":
    main()
