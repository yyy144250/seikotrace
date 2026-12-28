// Read the private demo database created by example.py. No writer or migrations.
import {lstatSync} from "node:fs";
import {dirname, resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {startWorkbench} from "seikotrace/ui";

const [path, rates] = process.argv.slice(2);
if (process.argv.length !== 4 || !path || !rates) {
  console.error("Usage: node read.mjs DB RATES");
  process.exit(1);
}
const file = resolve(path);

function* read({from, until, limit}) {
  const dir = lstatSync(dirname(file)), stat = lstatSync(file);
  if (!dir.isDirectory() || !stat.isFile() || stat.nlink !== 1 ||
      [dir, stat].some(s => s.uid !== process.getuid() || s.mode & 0o077))
    throw new Error("Expected a private SQLite store");

  // A new read-only connection per refresh. Wait at most two seconds for a lock.
  const db = new DatabaseSync(file, {readOnly:true, timeout:2000});
  try {
    const query = db.prepare(`
      SELECT trace_id, started_at, record FROM seikotrace_runs
      WHERE started_at >= ? AND started_at < ?
      ORDER BY started_at, trace_id LIMIT ?
    `);
    for (const row of query.iterate(from, until, limit)) {
      const record = JSON.parse(row.record);
      if (row.trace_id !== record.run.traceId || row.started_at !== record.run.startedAt)
        throw new Error("Stored run metadata mismatch");
      yield record; // The workbench validates v1 records and enforces the requested window.
    }
  } finally {
    db.close();
  }
}

try {
  const {url, server} = await startWorkbench({read, rates, demo:true});
  const stop = () => server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(url);
} catch {
  console.error("Could not start the local workbench");
  process.exitCode = 1;
}
