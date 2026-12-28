"""Reproducible, single-reader PostgreSQL benchmark with a disposable database.

Run from the checkout with PYTHONPATH=python/src and psycopg 3 installed.
Uses synthetic v1 JSONB, the real ingest function and the actual HTTP viewer.
"""
import argparse
import json
import math
import platform
import sys
from contextlib import closing
from http.client import HTTPConnection
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import perf_counter, time_ns

import psycopg
from psycopg.types.json import Jsonb

from pg_scratch import database
from seikotrace.postgres import PostgresStore
from seikotrace.ui import _Server, serve_workbench


HOUR = 3_600_000
DAY = 24 * HOUR
SCOPE = ("bench", "support", "demo", "answer")
RATES = [dict(provider="demo", model="mini", input=2, cached=1, output=4)]
# All rows share one scope. One metered model span, one tool, one more model
# span (10% missing usage), no caller-supplied request IDs or source text.
# Generate on the DB side to keep seed time separate from SDK validation time.
SEED = """
WITH args AS (SELECT %s::bigint AS start_ms, %s::bigint AS n),
rows AS (
    SELECT jsonb_build_object('version',1,
        'flow','{"version":1,"sources":[],"events":[],"dropped":0}'::jsonb,
        'run',jsonb_build_object(
            'version',1,'traceId',lpad(to_hex(i),32,'0'),
            'app','support','environment','demo','name','answer',
            'startedAt',start_ms + (i-1)*2592000000/n,
            'durationMs',200,'status',CASE i %% 100
                WHEN 0 THEN 'canceled' WHEN 1 THEN 'error' WHEN 2 THEN 'unknown' ELSE 'ok' END,
            'spans',jsonb_build_array(
                '{"id":"1111111111111111","kind":"model","status":"ok","name":"plan",
                 "model":"mini","provider":"demo","startMs":0,"durationMs":65}'::jsonb ||
                 jsonb_build_object('usage',jsonb_build_object('input',300+i%%997,'output',40,'cached',100)),
                '{"id":"2222222222222222","kind":"tool","status":"ok","name":"lookup",
                  "startMs":65,"durationMs":35,"outputBytes":1024}'::jsonb,
                '{"id":"3333333333333333","kind":"model","status":"ok","name":"reply",
                 "model":"mini","provider":"demo","startMs":100,"durationMs":100}'::jsonb ||
                CASE WHEN i%%10=0 THEN '{}'::jsonb
                     ELSE '{"usage":{"input":1800,"output":80,"cached":500}}'::jsonb END
            ))) AS doc
    FROM args, generate_series(%s::bigint,%s::bigint) i
)
SELECT seikotrace.ingest('bench',jsonb_agg(doc)) FROM rows
"""
SUMMARY = """
SELECT bucket FROM seikotrace.summary(%s,%s,%s,%s,%s,%s,%s,%s)
ORDER BY (bucket->>'from')::bigint
"""
DETAIL = """
SELECT record FROM seikotrace.runs
WHERE tenant=%s AND app=%s AND environment=%s AND operation=%s AND started_ms >= %s AND started_ms < %s
ORDER BY started_ms, trace_id LIMIT 10001
"""
# Independent reference scan over the actual records, not rollups or facts().
REFERENCE = """
SELECT count(*), count(*) FILTER (WHERE record #>> '{run,status}'='ok'),
       sum((record #>> '{run,spans,0,usage,input}')::bigint)
          + sum(coalesce((record #>> '{run,spans,2,usage,input}')::bigint,0))
FROM seikotrace.runs
WHERE tenant=%s AND app=%s AND environment=%s AND operation=%s AND started_ms >= %s AND started_ms < %s
"""


def timed(query, repeats):
    result = query()  # warm-up
    samples = []
    for _ in range(repeats):
        start = perf_counter()
        result = query()
        samples.append((perf_counter()-start)*1000)
    samples.sort()
    return result, {f"p{p}Ms": round(samples[math.ceil(repeats*p/100)-1], 3) for p in (50, 95)}


def plan(db, query, params):
    doc = db.execute("EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + query, params).fetchone()[0][0]
    scans = []

    def visit(node):
        if "Relation Name" in node:
            scans.append(dict(relation=node["Relation Name"], method=node["Node Type"],
                              index=node.get("Index Name"), rows=node["Actual Rows"]*node["Actual Loops"]))
        for child in node.get("Plans", []):
            visit(child)
    visit(doc["Plan"])
    return scans


def viewer_store(name):
    def connect():
        return psycopg.connect(dbname=name, options="-c default_transaction_read_only=on -c statement_timeout=30000")

    return PostgresStore(connect, tenant=SCOPE[0], app=SCOPE[1], environment=SCOPE[2], name=SCOPE[3])


def check_http(name, repeats, n, output):
    store = viewer_store(name)
    with TemporaryDirectory() as tmp:
        rates = Path(tmp) / "prices.json"
        rates.write_text(json.dumps(RATES))
        with _Server(read=store.read, summary=store.summary, rates=rates, demo=True) as server:
            thread = Thread(target=server.serve_forever)
            thread.start()
            try:
                def get(suffix="?window=30d", expected=200):
                    with closing(HTTPConnection(server.host, timeout=35)) as client:
                        client.request("GET", "/api/snapshot" + suffix,
                                       headers={"Authorization": "Bearer " + server.token})
                        response = client.getresponse()
                        assert response.status == expected, response.status
                        return response.read()

                raw, metrics = timed(get, repeats)
                data = json.loads(raw)
                assert data["version"] == 2 and "records" not in data
                # Rolling time moves while loading. The sample is placed away from the edge.
                assert sum(b["runs"] for b in data["buckets"]) == n
                if output:
                    Path(output).write_bytes(raw)
                day = max(data["buckets"], key=lambda b: b["runs"])
                if day["runs"] > 10000:
                    error = json.loads(get(f"?from={day['from']}&until={day['until']}", 422))
                    assert error == {"window": "detail", "error": "limit"}
                query = f"?from={day['from']}&until={day['from']+300000}"
                body, detail = timed(lambda: get(query), repeats)
                records = json.loads(body)["records"]
                assert records and all(day["from"] <= r["run"]["startedAt"] < day["from"]+300000 for r in records)
                return dict(**metrics, bytes=len(raw), buckets=len(data["buckets"])), dict(
                    **detail, rows=len(records), bytes=len(body), checkedOverflow=day["runs"] > 10000)
            finally:
                server.shutdown()
                thread.join()


def benchmark(db, name, n, repeats, output):
    # Measure the same unprepared query plan as a fresh workbench connection.
    db.prepare_threshold = None
    end = time_ns()//1_000_000
    start = end-30*DAY
    # Leave 1 hour clear of the oldest boundary so all rows also fit the moving UI window.
    first = start + HOUR
    divisor = math.ceil(n * (30*DAY) / (30*DAY-HOUR))
    seed = perf_counter()
    for i in range(1, n+1, 250):
        last = min(i+249, n)
        inserted, = db.execute(SEED, (first, divisor, i, last)).fetchone()
        assert inserted == last-i+1
        if last % 100000 == 0:
            print(f"seeded {last:,} synthetic runs", file=sys.stderr, flush=True)
    result = dict(version=db.info.server_version, arch=platform.machine(), syntheticRuns=n,
                  modelCalls=n*2, seedSeconds=round(perf_counter()-seed, 2), warmRepetitions=repeats)
    db.execute("ANALYZE seikotrace.runs")
    db.execute("ANALYZE seikotrace.rollups")
    result["sizesBytes"] = {table: db.execute("SELECT pg_total_relation_size(%s)", ("seikotrace."+table,)).fetchone()[0]
                            for table in ("runs", "rollups")}
    result["rollupRows"] = db.execute("SELECT count(*) FROM seikotrace.rollups").fetchone()[0]
    t = perf_counter()
    reference = db.execute(REFERENCE, (*SCOPE, start, end)).fetchone()
    result["rawCheckMs"] = round(1000*(perf_counter()-t), 2)
    for label, span, step in (("1h", HOUR, 300000), ("24h", DAY, HOUR), ("7d", 7*DAY, HOUR), ("30d", 30*DAY, DAY)):
        args = (*SCOPE, end-span, end, step, Jsonb(RATES))
        rows, stats = timed(lambda: db.execute(SUMMARY, args).fetchall(), repeats)
        total = {k: sum(b[k] for b, in rows) for k in ("runs", "ok", "modelCalls", "metered", "input", "priced")}
        if label == "30d":
            assert (total["runs"], total["ok"], total["input"]) == reference
            assert total["runs"] == n and total["modelCalls"] == 2*n
            assert total["metered"] == total["priced"] == 2*n-n//10
        scans = plan(db, SUMMARY, args)
        if n >= 1_000_000:
            assert not any(s["relation"] == "runs" and "Seq Scan" in s["method"] for s in scans), scans
        result[label] = dict(**stats, **total, buckets=len(rows), scans=scans)
    detail_args = (*SCOPE, end-DAY, end-DAY+300000)
    records, stats = timed(lambda: db.execute(DETAIL, detail_args).fetchall(), repeats)
    assert 0 < len(records) < 10001
    result["detail5m"] = dict(**stats, rows=len(records), scans=plan(db, DETAIL, detail_args))
    result["http30d"], result["httpDetail5m"] = check_http(name, repeats, n, output)
    return result


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Benchmark requires Python assertions")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rows", type=int, default=1_000_000)
    parser.add_argument("--repeat", type=int, default=30)
    parser.add_argument("--ui", action="store_true", help="open an interactive workbench until Ctrl+C")
    parser.add_argument("--snapshot", help="write synthetic summary JSON for a UI check")
    args = parser.parse_args()
    if not 10_000 <= args.rows <= 2_000_000 or not 5 <= args.repeat <= 100:
        parser.error("Expected 10000..2000000 rows and 5..100 samples")
    with database() as name, psycopg.connect(dbname=name, autocommit=True) as db:
        print(json.dumps(benchmark(db, name, args.rows, args.repeat, args.snapshot), indent=2), flush=True)
        if args.ui:
            store = viewer_store(name)
            with TemporaryDirectory() as tmp:
                rates = Path(tmp) / "prices.json"
                rates.write_text(json.dumps(RATES))
                serve_workbench(store.read, summary=store.summary, rates=rates, demo=True)
