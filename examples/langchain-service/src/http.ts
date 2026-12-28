import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";

export function send(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(payload));
}

export async function listen(
  path: string,
  limit: number,
  handle: (body: unknown, res: ServerResponse) => Promise<void>,
) {
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== path) {
      return send(res, 404, { error: "not_found" });
    }
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      return send(res, 415, { error: "expected_json" });
    }
    let body: unknown;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > limit) return send(res, 413, { error: "too_large" });
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return send(res, 400, { error: "invalid_json" });
    }
    try {
      await handle(body, res);
    } catch {
      send(res, 500, { error: "request_failed" });
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing address");
  return {
    url: `http://127.0.0.1:${address.port}${path}`,
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    },
  };
}
