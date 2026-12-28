import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { finished } from "node:stream/promises";
import { validateRates, type Rate } from "./cost.js";
import { createJournal } from "./journal.js";

const host = "127.0.0.1";
const maxBytes = 32 * 1024 * 1024;
const maxRates = 1024 * 1024;
const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

interface Options {
  paths: string[];
  demo: boolean;
  rates?: string;
  port: number;
}

class SnapshotError extends Error {
  constructor(readonly code: "journal" | "limit" | "duplicate" | "rates") { super(code); }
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
    const rates: Rate[] = JSON.parse(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
    validateRates(rates);
    // validateRates checks all five required fields, but permits additional metadata.
    if (rates.some(row => Object.keys(row).length !== 5)) throw new SnapshotError("rates");
    return rates;
  } catch (error) {
    if (error instanceof SnapshotError) throw error;
    throw new SnapshotError("rates");
  }
}

async function snapshot({paths, rates, demo}: Options) {
  if (paths.length > 16) throw new SnapshotError("limit");
  const traces = new Set<string>(), requests = new Set<string>();
  const records: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    const start = records.length;
    for await (const record of createJournal(path, {maxBytes}).read()) {
      const line = JSON.stringify(record);
      bytes += Buffer.byteLength(line) + 1; // Include the JSONL newline.
      if (bytes > maxBytes || records.length >= 10000) throw new SnapshotError("limit");
      if (traces.has(record.run.traceId)) throw new SnapshotError("duplicate");
      traces.add(record.run.traceId);
      for (const {requestId} of record.run.spans) {
        if (!requestId) continue;
        if (requests.has(requestId)) throw new SnapshotError("duplicate");
        requests.add(requestId);
      }
      records.push(line);
    }
    // Journal readers tolerate a missing first file. Never silently skip a shard.
    if (paths.length > 1 && records.length === start && !(await lstat(path)).isFile())
      throw new SnapshotError("journal");
  }
  const prices = rates ? await readRates(rates) : [];
  // Keep only validated, serialized rows in memory. Send nothing until all passed.
  return `{"version":1,"records":[${records.join(",")}],"rates":${JSON.stringify(prices)},"demo":${demo}}`;
}

// Serialize refreshes across tabs, including writes to a slow client.
function createRefresh(options: Options) {
  let tail = Promise.resolve();
  return (res: ServerResponse) => {
    tail = tail.then(async () => {
      if (res.destroyed) return;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      try {
        res.end(await snapshot(options));
      } catch (error) {
        const code = error instanceof SnapshotError ? error.code :
          error instanceof Error && error.message === "Journal exceeds maxBytes" ? "limit" : "journal";
        res.writeHead(422).end(JSON.stringify({error:code}));
      }
      await finished(res, {cleanup:true});
    }).catch(() => { res.destroy(); });
    return tail;
  };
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

  if (req.url === "/api/snapshot") {
    const actual = Buffer.from(headers.authorization?.[0] ?? "");
    if (headers.authorization?.length !== 1 || actual.length !== auth.length || !timingSafeEqual(actual, auth))
      return res.writeHead(401).end();
    return refresh(res);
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

export async function startUI(options: Options) {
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
