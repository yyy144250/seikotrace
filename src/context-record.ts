import type { Report } from "./tracer.js";
import type { Flow } from "./flow.js";
import type { Run } from "./wire.js";
import { parseRun } from "./validate.js";
import { parseFlow } from "./validate-flow.js";

/** Persist only measured inputs. Recompute advice and fees when reading. */
export interface ContextRecord {
  version: 1;
  run: Run;
  flow: Flow;
}

export function parseContextRecord(value: unknown): ContextRecord {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) ||
        ![Object.prototype,null].includes(Object.getPrototypeOf(value)) ||
        Object.keys(value).some(k => !["version","run","flow"].includes(k))) throw new TypeError();
    const record = value as ContextRecord;
    if (record.version !== 1) throw new TypeError();
    const run = parseRun(record.run);
    return {version:1,run,flow:parseFlow(record.flow,run)};
  } catch {
    throw new TypeError("Invalid SeikoTrace context record");
  }
}

export function contextRecord(report: Pick<Report, "run"|"flow">): ContextRecord {
  return parseContextRecord({version:1,run:report.run,flow:report.flow});
}
