import { summarize as aggregate, type Rate } from "./cost.js";
import type { Run } from "./wire.js";
import { parseRun } from "./validate.js";

// Count failures, never double-count a replayed trace or gateway request.
export function checkedRuns(runs: readonly Run[]): Run[] {
  const seen = new Set<string>();
  const requests = new Set<string>();
  const checked = runs.map(parseRun);
  for (const run of checked) {
    if (run.app !== checked[0].app || run.environment !== checked[0].environment)
      throw new TypeError("Use separate reports for different applications or environments");
    if (seen.has(run.traceId)) throw new TypeError("Duplicate run");
    seen.add(run.traceId);
    for (const span of run.spans) {
      if (!span.requestId) continue;
      if (requests.has(span.requestId)) throw new TypeError("Duplicate model request");
      requests.add(span.requestId);
    }
  }
  return checked;
}

export function summarize(runs: readonly Run[], rates: readonly Rate[] = []) {
  return aggregate(checkedRuns(runs),rates);
}
