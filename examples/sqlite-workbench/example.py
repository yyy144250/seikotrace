"""A private local SQLite store for SeikoTrace v1 records (POSIX)."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import stat

from seikotrace import Journal, parse_context_record


WINDOW = """
    SELECT trace_id, started_at, record FROM seikotrace_runs
    WHERE started_at >= ? AND started_at < ?
    ORDER BY started_at, trace_id LIMIT ?
"""


class Store:
    def __init__(self, path):
        self.path = Path(path).absolute()

    def _connect(self, *, write=False):
        parent = self.path.parent
        if write:
            parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory = parent.lstat()
        if (not stat.S_ISDIR(directory.st_mode) or directory.st_uid != os.getuid()
                or directory.st_mode & 0o077):
            raise ValueError("Use a private directory (0700)")
        if write:
            try:
                self.path.touch(mode=0o600, exist_ok=False)
            except FileExistsError:
                pass  # Another callback may have created the file first.
        file = self.path.lstat()
        if (not stat.S_ISREG(file.st_mode) or file.st_nlink != 1
                or file.st_uid != os.getuid() or file.st_mode & 0o077):
            raise ValueError("Use a private SQLite file (0600)")
        mode = "rw" if write else "ro"
        return sqlite3.connect(self.path.as_uri() + "?mode=" + mode, uri=True, timeout=2)

    def read(self, *, start_ms, end_ms, limit):
        """Each workbench refresh gets a fresh read-only connection."""
        with closing(self._connect()) as db:
            for trace_id, started_at, raw in db.execute(WINDOW, (start_ms, end_ms, limit)):
                record = parse_context_record(json.loads(raw))
                run = record["run"]
                if (trace_id, started_at) != (run["traceId"], run["startedAt"]):
                    raise ValueError("Stored run metadata mismatch")
                yield record

    def append(self, record):
        """Use with create_tracer(on_run_end=store.append, ...)."""
        self._write([record])

    def _write(self, records):
        with closing(self._connect(write=True)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not self.path.stat().st_size:
                db.execute("""CREATE TABLE seikotrace_runs (
                    trace_id TEXT PRIMARY KEY NOT NULL, started_at INTEGER NOT NULL, record TEXT NOT NULL
                )""")
                db.execute("CREATE INDEX runs_by_start ON seikotrace_runs(started_at, trace_id)")
            for item in records:
                record = parse_context_record(item)
                run = record["run"]
                key = run["traceId"]
                previous = db.execute("SELECT record FROM seikotrace_runs WHERE trace_id = ?", (key,)).fetchone()
                if previous:
                    if json.loads(previous[0]) != record:
                        raise ValueError("Conflicting content for the same trace ID")
                    continue
                db.execute("INSERT INTO seikotrace_runs(trace_id, started_at, record) VALUES (?, ?, ?)",
                           (key, run["startedAt"], json.dumps(record, separators=(",", ":"))))
            return db.total_changes

    def seed(self, directory):
        def examples():
            for app in ("bundle-agent", "langchain-agent", "langgraph-agent"):
                found = False
                for record in Journal(Path(directory) / (app + ".jsonl")).read():
                    if record["run"]["app"] != app:
                        raise ValueError("Unexpected demo app")
                    found = True
                    yield record
                if not found:
                    raise ValueError("Missing or empty demo journal")
        return self._write(examples())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for action, source in (("seed", "demo_dir"), ("ui", "rates")):
        cmd = commands.add_parser(action)
        cmd.add_argument("db", type=Path)
        cmd.add_argument(source, type=Path)
    args = parser.parse_args()
    store = Store(args.db)
    if args.command == "seed":
        print(f"Inserted {store.seed(args.demo_dir)} new demo runs")
    else:
        from seikotrace.ui import serve_workbench

        serve_workbench(store.read, rates=args.rates, demo=True)
