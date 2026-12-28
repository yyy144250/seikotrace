"""Check example grants in a disposable test cluster. Requires a role administrator."""
from pathlib import Path

import psycopg
from pg_scratch import database

GRANTS = Path(__file__).resolve().parents[1] / "examples/postgres-agent/grants.sql"
WRITE = """
SELECT seikotrace.ingest('demo',
    '[{"version":1, "run":{"version":1, "app":"support", "name":"answer",
    "environment":"test", "startedAt":7, "durationMs":1, "status":"ok",
    "traceId":"11111111111111111111111111111111",
    "spans":[{"kind":"model","provider":"p","model":"m","name":"call","status":"ok",
    "id":"2222222222222222","requestId":"f918354a-b3b5-4750-acee-5f9a4b006ef2",
    "startMs":0,"durationMs":1}]},
    "flow":{"version":1,"sources":[],"events":[],"dropped":0}}]'::jsonb)
"""


def denied(conn, query):
    try:
        with conn.transaction():
            conn.execute(query)
    except psycopg.errors.InsufficientPrivilege:
        return
    raise RuntimeError("Unexpected write permission")


if __name__ == "__main__":
    with database() as db, psycopg.connect(dbname=db, autocommit=True) as conn:
        # Never leave role objects behind, even on a failed assertion.
        with conn.transaction(force_rollback=True):
            conn.execute("CREATE ROLE seikotrace_writer NOLOGIN")
            conn.execute("CREATE ROLE seikotrace_viewer NOLOGIN")
            conn.execute(GRANTS.read_text(encoding="utf-8"))
            conn.execute("SET LOCAL ROLE seikotrace_writer")
            inserted = [conn.execute(WRITE).fetchone()[0] for _ in range(2)]
            assert inserted == [1, 0]
            denied(conn, "DELETE FROM seikotrace.runs")
            conn.execute("SET LOCAL ROLE seikotrace_viewer")
            assert conn.execute("SELECT count(*) FROM seikotrace.runs").fetchone() == (1,)
            # Exercise both the full precomputed path and the clipped edge facts.
            for end in (8, 300000):
                row = conn.execute("""SELECT bucket FROM seikotrace.summary(
                    'demo','support','test','answer',0,%s,300000,'[]')""", (end,)).fetchone()[0]
                assert row["runs"] == row["modelCalls"] == 1
            denied(conn, WRITE)
            denied(conn, "UPDATE seikotrace.rollups SET n=0")
            denied(conn, "INSERT INTO seikotrace.runs DEFAULT VALUES")
    print("PostgreSQL role checks passed")
