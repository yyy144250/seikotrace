import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { contextTimeline, type Report } from "seikotrace";
import type { DiagnosisRequest } from "./bundle.ts";
import type { diagnose } from "./diagnose.ts";
import { startService } from "./server.ts";
import type { Receipt } from "./simulator.ts";

type Mode = DiagnosisRequest["mode"];
type Scenario = DiagnosisRequest["scenario"];
interface Sample {
  caseId: string;
  scenario: Scenario;
  report: Report;
  received: Receipt[];
}

export const expected = {
  direct: { status: "diagnosed", dependency: "pdf-reader", path: ["app", "pdf-reader"],
    growthBytes: 80000, excessBytes: 30000 },
  transitive: { status: "diagnosed", dependency: "geo-data", path: ["app", "charts", "geo-data"],
    growthBytes: 130000, excessBytes: 80000 },
  missing: { status: "insufficient_evidence" },
};

function verifyDelivery({ run, metrics, flow }: Report, received: Receipt[], lookup: boolean) {
  const names = ["read_bundle", "read_budget"];
  if (lookup) names.push("read_importers");
  const spans = run.spans.filter(span => span.kind === "tool");
  assert.deepEqual(spans.map(span => span.name), names);
  assert.equal(metrics.toolCalls, names.length);
  assert.equal(metrics.modelCalls, names.length + 1);
  assert.equal(received.length, metrics.modelCalls);
  assert.equal(metrics.input, received.reduce((sum, turn) => sum + turn.input, 0));
  assert.equal(metrics.output, received.reduce((sum, turn) => sum + turn.output, 0));
  assert.equal(metrics.coverage, "full");
  assert.equal(metrics.dropped, 0);
  assert.equal(flow.dropped, 0);
  assert.equal(flow.sources.length, names.length);

  // The fixture appends exactly one new tool result per turn after the first.
  const timeline = contextTimeline(flow);
  assert.equal(timeline.length, received.length);
  for (const [i, { tools }] of received.entries()) {
    assert.deepEqual(tools.map(t => t.name), names.slice(0, i));
    const firstSeenBytes = tools.at(-1)?.bytes ?? 0;
    const matchedBytes = tools.reduce((sum, tool) => sum + tool.bytes, 0);
    assert.deepEqual(timeline[i], {
      requestIndex: i + 1, httpStatus: 200, unknown: 0,
      matchedBytes, firstSeenBytes, carriedBytes: matchedBytes - firstSeenBytes, duplicateBytes: 0,
      tools: tools.map(({ name }, j) => ({ name, toolId: spans[j].id, copies: 1 })),
    });
  }

  for (const span of spans) {
    const source = flow.sources.find(s => s.toolId === span.id);
    assert(source);
    const copies = received.flatMap(r => r.tools).filter(t => t.name === span.name);
    assert.equal(source.name, span.name);
    assert.equal(span.outputBytes, source.bytes);
    assert(copies.every(copy => copy.bytes === source.bytes));
    assert.equal(source.preparedCopies, copies.length);
    assert.equal(source.sentCopies, copies.length);
    assert.equal(source.sentRequests, copies.length);
    assert.equal(source.sentBytes, copies.reduce((sum, tool) => sum + tool.bytes, 0));
    // read_bundle returns compact JSON with one field. The peer only stores lengths.
    const fields = span.name === "read_bundle"
      ? [{ name: "modules", bytes: copies[0].bytes - Buffer.byteLength('{"modules":}') }]
      : undefined;
    assert.deepEqual(source.fields, fields);
  }
}

export async function sample(url: string, mode: Mode, scenario: Scenario, repeat: number): Promise<Sample> {
  const response = await fetch(url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode, scenario }), redirect: "error", signal: AbortSignal.timeout(15000),
  });
  const result = await response.json() as Awaited<ReturnType<typeof diagnose>>;
  const decision = mode === "clipped" ? expected.missing : expected[scenario];
  const success = decision.status === "diagnosed";
  assert.equal(response.status, success ? 200 : 422);
  assert.equal(result.mode, mode);
  assert.equal(result.scenario, scenario);
  assert.equal(result.metering, "simulated");
  assert(isDeepStrictEqual(result.outcome, decision), `Unexpected outcome for ${mode}/${scenario}`);
  const { report, received } = result;
  assert.equal(report.run.status, success ? "ok" : "error");
  verifyDelivery(report, received, mode === "optimized" && scenario !== "direct");
  return { caseId: `${scenario}-${repeat}`, scenario, report, received };
}

export async function collectTraffic(repeats = 3) {
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) {
    throw new RangeError("repeats must be an integer from 1 to 10");
  }
  const traffic: Record<Mode, Sample[]> = { baseline: [], optimized: [], clipped: [] };
  const service = await startService();
  try {
    for (let repeat = 1; repeat <= repeats; repeat++) {
      for (const mode of ["baseline", "optimized", "clipped"] as const) {
        const scenarios: Scenario[] = mode === "clipped" ? ["transitive"] : ["direct", "transitive", "missing"];
        // At most three simultaneous requests. Drain siblings before closing on failure.
        const batch = await Promise.allSettled(scenarios.map(s => sample(service.url, mode, s, repeat)));
        for (const item of batch) {
          if (item.status === "rejected") throw item.reason;
          traffic[mode].push(item.value);
        }
      }
    }
    return traffic;
  } finally {
    await service.close();
  }
}
