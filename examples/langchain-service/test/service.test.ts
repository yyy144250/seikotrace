import assert from "node:assert/strict";
import { after, test } from "node:test";
import { startService } from "../src/server.ts";
import type { diagnose } from "../src/diagnose.ts";
import type { DiagnosisRequest } from "../src/bundle.ts";
import { startSimulator } from "../src/simulator.ts";

const service = await startService();
after(() => service.close());

function post(body: string) {
  return fetch(service.url, { method: "POST", headers: { "content-type": "application/json" }, body });
}

const decisions = {
  direct: { status: "diagnosed", dependency: "pdf-reader", path: ["app", "pdf-reader"],
    growthBytes: 80000, excessBytes: 30000 },
  transitive: { status: "diagnosed", dependency: "geo-data", path: ["app", "charts", "geo-data"],
    growthBytes: 130000, excessBytes: 80000 },
  missing: { status: "insufficient_evidence" },
};

async function check(mode: DiagnosisRequest["mode"], scenario: DiagnosisRequest["scenario"]) {
  const response = await post(JSON.stringify({ mode, scenario }));
  const expected = mode === "clipped" && scenario === "transitive" ? decisions.missing : decisions[scenario];
  const success = expected.status === "diagnosed";
  const text = await response.text();
  assert.doesNotMatch(text, /fixture-|tool_calls|usage_metadata|module-17|call_read/);
  assert.equal(response.status, success ? 200 : 422);
  const result: Awaited<ReturnType<typeof diagnose>> = JSON.parse(text);
  assert.equal(result.metering, "simulated");
  assert.equal(result.mode, mode);
  assert.equal(result.scenario, scenario);
  assert.deepEqual(result.outcome, expected);
  assert.doesNotMatch(JSON.stringify(result.report), /pdf-reader|geo-data|charts|growthBytes|limitBytes/);
  const { run, metrics, flow, insights } = result.report;
  assert.equal(insights.some(i => i.code === "repeated_context"), mode === "baseline");
  assert.equal(insights.some(i => i.code === "repeated_tool"), false);
  assert.equal(insights.some(i => i.code === "business_failure"), !success);
  const { received } = result;
  assert(run.traceId);
  assert.equal(run.status, success ? "ok" : "error");
  const names = ["read_bundle", "read_budget"];
  if (mode === "optimized" && scenario !== "direct") names.push("read_importers");
  const toolSpans = run.spans.filter(span => span.kind === "tool");
  assert.deepEqual(toolSpans.map(span => span.name), names);
  assert.equal(metrics.modelCalls, names.length + 1);
  assert.equal(metrics.toolCalls, names.length);
  assert.equal(metrics.modelErrors, 0);
  assert.equal(metrics.coverage, "full");
  assert.equal(metrics.cached, 0);
  assert.equal(metrics.cacheReports, metrics.modelCalls);
  assert.equal(metrics.input, received.reduce((n, r) => n + r.input, 0));
  assert.equal(metrics.output, received.reduce((n, r) => n + r.output, 0));
  assert(metrics.costUsd !== null);
  assert.equal(metrics.costUsd, (metrics.input * 2 + metrics.output * 4) / 1e6);
  assert.equal(metrics.perSuccessUsd, success ? metrics.costUsd : null);

  // Cross-check LangChain callbacks and fetch observations against the actual peer.
  assert.equal(received.length, metrics.modelCalls);
  assert.equal(flow.dropped, 0);
  assert.equal(flow.sources.length, names.length);
  for (const [i, receipt] of received.entries()) {
    assert.deepEqual(receipt.tools.map(tool => tool.name), names.slice(0, i));
  }
  for (const stage of ["prepared", "sent"]) {
    const events = flow.events.filter(event => event.stage === stage);
    assert.equal(events.length, received.length);
    for (const [i, event] of events.entries()) {
      assert.equal(event.unknown, 0);
      assert.deepEqual(event.toolIds, toolSpans.slice(0, i).map(span => span.id));
    }
  }
  for (const span of toolSpans) {
    const source = flow.sources.find(s => s.toolId === span.id);
    assert(source);
    assert.equal(source.name, span.name);
    if (span.name === "read_bundle") {
      assert.deepEqual(source.fields, [{name:"modules", bytes:source.bytes - Buffer.byteLength('{"modules":}')}]);
    } else {
      assert.equal(source.fields, undefined);
    }
    const copies = received.flatMap(r => r.tools).filter(tool => tool.name === span.name);
    assert(copies.every(tool => tool.bytes === source.bytes));
    assert.equal(source.preparedCopies, copies.length);
    assert.equal(source.sentCopies, copies.length);
    assert.equal(source.sentRequests, copies.length);
    assert.equal(source.sentBytes, source.bytes * copies.length);
  }
  return { cost: metrics.costUsd, bundle: flow.sources.find(s => s.name === "read_bundle")!, result };
}

test("send the same full report twice after a single read, then shrink the tool output", async () => {
  const before = await check("baseline", "direct");
  const after = await check("optimized", "direct");
  assert.equal(before.bundle.sentCopies, 2);
  assert.equal(after.bundle.sentCopies, 2);
  assert.equal(before.bundle.bytes, 19057);
  assert.equal(after.bundle.bytes, 83);
  assert.equal(before.result.report.metrics.input, 11080);
  assert.equal(after.result.report.metrics.input, 314);
  assert(after.cost < before.cost);
});

test("fetch the transitive path on demand and show the cheaper but incorrect alternative", async () => {
  const before = await check("baseline", "transitive");
  const after = await check("optimized", "transitive");
  const clipped = await check("clipped", "transitive");
  assert.deepEqual(before.result.outcome, after.result.outcome);
  assert.equal(after.bundle.sentCopies, 3);
  assert.equal(clipped.result.outcome.status, "insufficient_evidence");
  assert(clipped.cost < after.cost && after.cost < before.cost);
});

test("missing source evidence stays a business error even with a successful detail call", async () => {
  await check("baseline", "missing");
  await check("optimized", "missing");
});

test("isolate nine concurrent HTTP requests and their receiver counters", async () => {
  const jobs = (["baseline", "optimized", "clipped"] as const).flatMap(mode =>
    (["direct", "transitive", "missing"] as const).map(scenario => check(mode, scenario)));
  const traces = (await Promise.all(jobs)).map(({ result }) => result.report.run.traceId);
  assert.equal(new Set(traces).size, jobs.length);
});

test("the simulator derives its answer from supplied tool data without scenario labels", async () => {
  const peer = await startSimulator();
  try {
    const messages = [
      { role: "user", content: "{}" },
      { role: "assistant", tool_calls: [
        { id: "a", function: { name: "read_bundle" } },
        { id: "b", function: { name: "read_budget" } },
      ] },
      { role: "tool", tool_call_id: "a", content: JSON.stringify({ modules: [
        { name: "small", growthBytes: 5, path: ["app", "small"] },
        { name: "icons", growthBytes: 31, path: ["app", "icons"] },
      ] }) },
      { role: "tool", tool_call_id: "b", content: JSON.stringify({ limitBytes: 14 }) },
    ];
    const response = await fetch(peer.url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages }),
    });
    assert.equal(response.status, 200);
    const { choices } = await response.json();
    assert.deepEqual(JSON.parse(choices[0].message.content), {
      status: "diagnosed", dependency: "icons", growthBytes: 31, excessBytes: 17, path: ["app", "icons"],
    });
  } finally {
    await peer.close();
  }
});

test("reject malformed or oversized requests without echoing submitted data", async () => {
  const bad = await post('{"mode":"optimized","scenario":"direct","extra":"fixture-test"}');
  assert.equal(bad.status, 400);
  assert.doesNotMatch(await bad.text(), /fixture-test/);
  assert.equal((await post("{")).status, 400);
  assert.equal((await post("x".repeat(1025))).status, 413);
  assert.equal((await fetch(service.url)).status, 404);
  assert.equal((await fetch(service.url, { method: "POST", body: "{}" })).status, 415);
});
