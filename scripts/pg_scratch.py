"""Isolated PostgreSQL integration tests. Never install into the connection database."""
import os
import secrets
from contextlib import contextmanager
from pathlib import Path

import psycopg
from psycopg import sql

MIGRATION = Path(__file__).resolve().parents[1] / "python/src/seikotrace/postgres.sql"


@contextmanager
def database():
    """Use libpq PG* settings for a local, disposable test cluster with CREATEDB."""
    host = os.environ.get("PGHOST", "")
    if (not host.startswith("/") or "," in host or os.getenv("PGHOSTADDR") or os.getenv("PGSERVICE")
            or not os.environ.get("PGPORT", "").isdigit()):
        raise RuntimeError("Explicit PGHOST (Unix socket directory) and PGPORT required")
    name = "seikotrace_test_" + secrets.token_hex(8)
    ident = sql.Identifier(name)
    with psycopg.connect(autocommit=True) as admin:
        if admin.execute("select inet_server_addr()").fetchone()[0] is not None:
            raise RuntimeError("Use a local PostgreSQL socket")
        admin.execute(sql.SQL("CREATE DATABASE {} TEMPLATE template0").format(ident))
        try:
            with psycopg.connect(dbname=name) as conn:
                conn.execute(MIGRATION.read_text(encoding="utf-8"))
            yield name
        finally:
            admin.execute(sql.SQL("DROP DATABASE {}").format(ident))
