import assert from "node:assert/strict";
import test from "node:test";
import { collectTraffic } from "../src/traffic.ts";
import { analyzeContext, contextRecord } from "seikotrace";

test("pair independent runs and keep the clipped regression separate", async () => {
  const { baseline, optimized, clipped } = await collectTraffic();
  const all = [...baseline, ...optimized, ...clipped];
  assert.deepEqual([baseline.length, optimized.length, clipped.length], [9, 9, 3]);
  assert.equal(new Set(all.map(s => s.report.run.traceId)).size, 21);
  assert.equal(new Set(baseline.map(s => s.caseId)).size, 9);
  assert.deepEqual(optimized.map(s => s.caseId), baseline.map(s => s.caseId));
  assert.deepEqual(clipped.map(s => s.caseId), baseline.filter(s => s.scenario === "transitive").map(s => s.caseId));
  assert(clipped.every(s => s.scenario === "transitive" && s.report.run.status === "error"));
  for (const group of [baseline, optimized]) {
    for (const scenario of ["direct", "transitive", "missing"]) {
      const runs = group.filter(s => s.scenario === scenario);
      assert.equal(runs.length, 3);
      assert(runs.every(s => s.report.run.status === (scenario === "missing" ? "error" : "ok")));
    }
  }
  for (const sample of all) {
    assert.deepEqual(Object.keys(sample).sort(), ["caseId", "received", "report", "scenario"]);
  }
  assert.doesNotMatch(JSON.stringify(all), /fixture-|module-17|call_read|tool_calls|pdf-reader|geo-data|growthBytes|limitBytes/);

  // Independent counts from the model peer. The extra optimized round carries the budget too.
  for (const [samples, turns, copies, bytes] of [
    [baseline, 27, 18, 342888],
    [optimized, 33, 24, 1722],
    [clipped, 9, 6, 414],
  ] as const) {
    const receipts = samples.flatMap(s => s.received);
    const bundles = receipts.flatMap(r => r.tools).filter(t => t.name === "read_bundle");
    assert.equal(receipts.length, turns);
    assert.equal(bundles.length, copies);
    assert.equal(bundles.reduce((sum, tool) => sum + tool.bytes, 0), bytes);
    const summary = analyzeContext(samples.map(s=>contextRecord(s.report)));
    const delivered = receipts.flatMap(r=>r.tools).reduce((sum,t)=>sum+t.bytes,0);
    const first = receipts.reduce((sum,r)=>sum+(r.tools.at(-1)?.bytes ?? 0),0);
    assert.equal(summary.sentBytes,delivered);
    assert.equal(summary.completeRuns,samples.length);
    assert.equal(summary.reviewBytes,delivered-first);
    assert.equal(summary.tools[0].name,"read_bundle");
    assert.equal(summary.tools[0].fields[0].name,"modules");
  }
});

test("reject out-of-range and non-integral repeat counts", async () => {
  for (const repeats of [-1, 0, 1.5, 11, NaN, Infinity]) {
    await assert.rejects(collectTraffic(repeats), RangeError);
  }
});

test("detect inconsistent peer counts and close the service even on failure", async t => {
  const send = globalThis.fetch;
  let serviceUrl = "";
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const response = await send(url, init);
    if (!url.endsWith("/diagnose")) return response;
    serviceUrl = url;
    const data = await response.json();
    data.received[1].tools[0].bytes++;
    return Response.json(data, { status: response.status });
  });
  await assert.rejects(collectTraffic(1), { name: "AssertionError" });
  assert(serviceUrl);
  await assert.rejects(send(serviceUrl, { signal: AbortSignal.timeout(1000) }), TypeError);
});
