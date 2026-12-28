import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { finished } from "node:stream/promises";
import { parseContextRecord, type ContextRecord } from "./context-record.js";
import { validateRates, type Rate } from "./cost.js";
import { createJournal, parseLocalJSON } from "./journal.js";
import { parseSummary, PostgresReadLimitError, type Summary, type SummaryWindow } from "./summary.js";

export type { Summary, SummaryBucket, SummaryScope } from "./summary.js";

const host = "127.0.0.1";
const maxRecords = 10000;
const api = "/api/snapshot";
const hours = {"1h":1, "24h":24, "7d":7*24, "30d":30*24};
type DataWindow = keyof typeof hours;
const steps = {"1h":300000, "24h":3600000, "7d":3600000, "30d":86400000};
type Target = {window: DataWindow} | {window: "detail"; from: number; until: number};
const maxBytes = 32 * 1024 * 1024;
const maxRates = 1024 * 1024;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

/** Unix milliseconds, inclusive from and exclusive until. Read up to limit, without truncating earlier. */
export interface WorkbenchQuery {
  readonly from: number;
  readonly until: number;
  readonly limit: number;
}

export type WorkbenchSummaryQuery = Readonly<SummaryWindow & {rates: readonly Rate[]}>;

type Rows = AsyncIterable<unknown> | Iterable<unknown>;
export interface WorkbenchOptions {
  /** Run an authorized query restricted to this window. Return v1 context records. */
  read: (query: WorkbenchQuery) => Rows | Promise<Rows>;
  /** Provide an aggregate for the same authorized scope. Enables detail windows up to one day. */
  summary?: (query: WorkbenchSummaryQuery) => Summary | Promise<Summary>;
  /** Optional local price file, reread on refresh. */
  rates?: string;
  demo?: boolean;
  port?: number;
}

interface Settings {
  demo: boolean;
  rates?: string;
  port: number;
}
type Options = Settings & ({paths: string[]} | Pick<WorkbenchOptions, "read" | "summary">);

class SnapshotError extends Error {
  constructor(readonly code: "journal" | "source" | "limit" | "duplicate" | "rates") { super(code); }
}

async function readRegular(path: string | URL, limit?: number) {
  const file = await open(path, readFlags);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Expected a regular file");
    if (limit !== undefined && stat.size > limit) throw new SnapshotError("limit");
    // Bound reads even if another process appends while we parse this snapshot.
    const bytes = Buffer.alloc(stat.size);
    let pos = 0;
    while (pos < bytes.length) {
      const {bytesRead} = await file.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw new Error("File truncated");
      pos += bytesRead;
    }
    return bytes;
  } finally {
    await file.close();
  }
}

async function readRates(path: string): Promise<Rate[]> {
  try {
    const bytes = await readRegular(path, maxRates);
    const rates = parseLocalJSON(bytes) as Rate[];
    validateRates(rates);
    // validateRates checks all five required fields, but permits additional metadata.
    if (rates.some(row => Object.keys(row).length !== 5)) throw new SnapshotError("rates");
    return rates;
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    throw new SnapshotError("rates");
  }
}

async function snapshot(options: Options, target?: Target) {
  const traces = new Set<string>(), requests = new Set<string>();
  const records: string[] = [];
  let bytes = 0;
  function add(record: ContextRecord) {
    const line = JSON.stringify(record);
    bytes += Buffer.byteLength(line) + 1; // Include the JSONL newline.
    if (bytes > maxBytes || records.length >= maxRecords) throw new SnapshotError("limit");
    if (traces.has(record.run.traceId)) throw new SnapshotError("duplicate");
    traces.add(record.run.traceId);
    for (const {requestId} of record.run.spans) {
      if (!requestId) continue;
      if (requests.has(requestId)) throw new SnapshotError("duplicate");
      requests.add(requestId);
    }
    records.push(line);
  }

  let source;
  if ("read" in options) {
    target ??= {window:"24h"};
    const until = target.window === "detail" ? target.until : Date.now();
    const from = target.window === "detail" ? target.from : until - hours[target.window] * 3600000;
    source = {window:target.window, from, until};
    if (options.summary && target.window !== "detail") {
      const step = steps[target.window];
      const rates = options.rates ? await readRates(options.rates) : [];
      const result = await options.summary({from, until, step, rates});
      const summary = parseSummary(result, {from, until, step});
      return JSON.stringify({version:2, demo:options.demo, source, ...summary});
    }
    // Keep the trusted bounds separate from the caller's copy of the query.
    const rows = await options.read({from, until, limit:maxRecords + 1});
    if (typeof rows === "string") throw new SnapshotError("source");
    for await (const row of rows) {
      const record = parseContextRecord(row);
      if (record.run.startedAt < from || record.run.startedAt >= until) throw new SnapshotError("source");
      add(record);
    }
  } else {
    if (options.paths.length > 16) throw new SnapshotError("limit");
    for (const path of options.paths) {
      const start = records.length;
      for await (const record of createJournal(path, {maxBytes}).read()) add(record);
      // Journal readers tolerate a missing first file. Never silently skip a shard.
      if (options.paths.length > 1 && records.length === start && !(await lstat(path)).isFile())
        throw new SnapshotError("journal");
    }
  }
  const prices = options.rates ? await readRates(options.rates) : [];
  // Keep only validated, serialized rows in memory. Send nothing until all passed.
  const extra = source ? `,"source":${JSON.stringify(source)}` : "";
  return `{"version":1,"records":[${records.join(",")}],"rates":${JSON.stringify(prices)},"demo":${options.demo}${extra}}`;
}

// Serialize refreshes across tabs, including writes to a slow client.
function createRefresh(options: Options) {
  let tail = Promise.resolve();
  function enqueue(res: ServerResponse, target?: Target) {
    tail = tail.then(async () => {
      if (res.destroyed) return;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      try {
        res.end(await snapshot(options, target));
      } catch (error) {
        const window = target?.window;
        const code = error instanceof SnapshotError ? error.code :
          error instanceof PostgresReadLimitError ? "limit" : window ? "source" :
          error instanceof Error && error.message === "Journal exceeds maxBytes" ? "limit" : "journal";
        res.writeHead(422).end(JSON.stringify({error:code, window}));
      }
      await finished(res, {cleanup:true});
    }).catch(() => { res.destroy(); });
    return tail;
  }
  const targets = new Map<string,DataWindow>();
  if ("read" in options) {
    targets.set(api, "24h");
    for (const name of Object.keys(hours) as DataWindow[]) targets.set(api + "?window=" + name, name);
  }
  function resolve(path: string): Target | undefined {
    const window = targets.get(path);
    if (window) return {window};
    if (!("read" in options && options.summary)) return;
    // Accept only canonical Unix milliseconds, with no duplicate or additional parameters.
    const match = /^\/api\/snapshot\?from=(0|[1-9]\d{0,15})&until=([1-9]\d{0,15})$/.exec(path);
    if (!match) return;
    const from = Number(match[1]), until = Number(match[2]);
    if (Number.isSafeInteger(from) && Number.isSafeInteger(until) && until > from && until - from <= 86400000)
      return {window:"detail", from, until};
  }
  return {enqueue, resolve};
}

async function respond(req: IncomingMessage, res: ServerResponse, auth: Buffer, refresh: ReturnType<typeof createRefresh>) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");

  const authority = `${host}:${req.socket.localPort}`;
  const headers = req.headersDistinct;
  if (headers.host?.length !== 1 || headers.host[0] !== authority ||
      (headers.origin && (headers.origin.length !== 1 || headers.origin[0] !== `http://${authority}`)))
    return res.writeHead(403).end();
  if (req.method !== "GET") return res.writeHead(405, {Allow:"GET"}).end();

  const target = refresh.resolve(req.url ?? "");
  if (req.url === api || target) {
    const actual = Buffer.from(headers.authorization?.[0] ?? "");
    if (headers.authorization?.length !== 1 || actual.length !== auth.length || !timingSafeEqual(actual, auth))
      return res.writeHead(401).end();
    return refresh.enqueue(res, target);
  }

  // Match the raw request target. Never resolve a user-supplied path or query.
  const path = req.url === "/" ? "/index.html" : req.url;
  if (!path || !/^\/(?:index\.html|[a-z][a-z0-9-]*\.(?:js|css))$/.test(path))
    return res.writeHead(404).end();
  try {
    const body = await readRegular(new URL("./web" + path, import.meta.url));
    const type = path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "text/html";
    return res.writeHead(200, {"Content-Type": type + "; charset=utf-8"}).end(body);
  } catch {
    return res.writeHead(404).end();
  }
}

/** Start the read-only loopback UI. Share the URL only with trusted users. Stop with server.close(). */
export async function startWorkbench({read, summary, rates, demo=false, port=0}: WorkbenchOptions) {
  if (typeof read !== "function" || typeof demo !== "boolean" ||
      (summary !== undefined && typeof summary !== "function") ||
      !Number.isInteger(port) || port < 0 || port > 65535 ||
      (rates !== undefined && (typeof rates !== "string" || !rates || rates.includes("\0"))))
    throw new TypeError("Invalid workbench options");
  return listen({read, summary, rates, demo, port});
}

/** @internal CLI journal mode has no window parameter. */
export function startUI({paths, rates, demo, port}: Settings & {paths: string[]}) {
  return listen({paths, rates, demo, port});
}

async function listen(options: Options) {
  const token = randomBytes(32).toString("hex");
  const auth = Buffer.from("Bearer " + token);
  const refresh = createRefresh(options);
  const server = createServer((req, res) => {
    respond(req, res, auth, refresh).catch(() => res.destroy());
  });
  server.setTimeout(30000);
  server.listen(options.port, host);
  await once(server, "listening");
  const {port} = server.address() as AddressInfo;
  return {url:`http://${host}:${port}/#${token}`, server};
}
