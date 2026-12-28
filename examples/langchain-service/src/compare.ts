import assert from "node:assert/strict";
import type { DiagnosisRequest } from "./bundle.ts";
import { rates, type diagnose } from "./diagnose.ts";
import { compareRuns, contextTimeline, formatComparison, formatReport } from "seikotrace";
import { startService } from "./server.ts";

const service = await startService();

async function sample(mode: DiagnosisRequest["mode"], scenario: DiagnosisRequest["scenario"]) {
  const res = await fetch(service.url, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode, scenario }),
  });
  const success = scenario !== "missing" && !(mode === "clipped" && scenario === "transitive");
  assert.equal(res.status, success ? 200 : 422);
  const result = await res.json() as Awaited<ReturnType<typeof diagnose>>;
  const { run, metrics, flow, insights } = result.report;
  assert.equal(run.status, success ? "ok" : "error");
  if (success) {
    const expected = scenario === "direct"
      ? {dependency:"pdf-reader", path:["app","pdf-reader"], growthBytes:80000, excessBytes:30000}
      : {dependency:"geo-data", path:["app","charts","geo-data"], growthBytes:130000, excessBytes:80000};
    assert.deepEqual(result.outcome, {status:"diagnosed", ...expected});
  }
  assert.equal(metrics.coverage, "full");
  assert(metrics.costUsd !== null);
  const bundle = flow.sources.find(source => source.name === "read_bundle");
  assert(bundle);
  const receipts = result.received.flatMap(round => round.tools).filter(t => t.name === "read_bundle");
  assert.equal(receipts.length, bundle.sentCopies);
  assert.equal(receipts.reduce((total, t) => total + t.bytes, 0), bundle.sentBytes);
  const timeline = contextTimeline(flow);
  assert.deepEqual(timeline.map(t=>t.matchedBytes),result.received.map(r=>r.tools.reduce((n,t)=>n+t.bytes,0)));
  return {
    pair: {caseId:scenario, run},
    evidence: {mode,scenario,report:result.report,received:result.received,timeline},
    outcome: result.outcome,
    row: {
      scenario, mode, status: run.status, models: metrics.modelCalls, tools: metrics.toolCalls,
      bundleBytes: bundle.bytes, prepared: bundle.preparedCopies, sent: bundle.sentCopies,
      received: receipts.length, input: metrics.input, cached: metrics.cached, output: metrics.output,
      simulatedUsd: metrics.costUsd, insights: insights.map(i => i.code).join(", "),
    },
  };
}

try {
  const samples = [], baseline = [], optimized = [];
  for (const scenario of ["direct", "transitive", "missing"] as const) {
    const before = await sample("baseline", scenario);
    const after = await sample("optimized", scenario);
    samples.push(before, after);
    baseline.push(before.pair);
    optimized.push(after.pair);
    assert.deepEqual(after.outcome, before.outcome);
    if (after.outcome.status === "diagnosed") {
      assert(after.row.simulatedUsd < before.row.simulatedUsd);
    }
  }
  const clipped = await sample("clipped", "transitive");
  assert.equal(clipped.outcome.status, "insufficient_evidence");
  samples.push(clipped);
  const summary = compareRuns(baseline, optimized, rates);
  const regression = compareRuns(baseline.filter(item => item.caseId === "transitive"), [clipped.pair], rates);
  assert.equal(summary.savings, "observed");
  assert.equal(regression.savings, "inconclusive");
  assert.deepEqual(regression.quality.regressed, ["transitive"]);
  const text = [
    "依赖体积诊断 · LangChain 本机实验 · 模型、Token 与美元单价均为模拟",
    "直接依赖 · 改动前", formatReport(samples[0].evidence.report),
    "直接依赖 · 只传摘要后", formatReport(samples[1].evidence.report),
    "按需补查与全量传入对照（包含原始证据缺失的失败案例）", formatComparison(summary),
    "反例 · 间接依赖被过度裁剪，无法再追溯来源", formatComparison(regression),
  ].join("\n\n");
  if (process.argv.includes("--json")) {
    console.log(JSON.stringify({version:1, metering:"simulated", rates, text, summary, regression,
      samples:samples.map(s=>s.evidence)}, null, 2));
  } else {
    console.log(text);
    console.table(samples.map(s=>s.row));
  }
} finally {
  await service.close();
}
