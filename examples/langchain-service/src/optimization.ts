import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { contextRecord, createJournal, diagnoseCost, verifyOptimization, type ContextCase } from "seikotrace";
import { buildCodeMap } from "./code-map.ts";
import { rates } from "./diagnose.ts";
import { startService } from "./server.ts";
import { sample } from "./traffic.ts";

const args = process.argv.slice(2);
const json = args[0] === "--json";
if (json) args.shift();
if (args.length && (args.length !== 2 || args[0] !== "--save" || !args[1]))
  throw new Error("Usage: npm run optimization -- [--json] [--save NEW_DIRECTORY]");
const directory = args[1];
if (directory) await mkdir(directory,{mode:0o700});

// The fixture defines each business case before any calls. Never pair by time or cost.
const service = await startService();
const optimized: ContextCase[] = [], baseline: ContextCase[] = [];
let clipped: ContextCase;
try {
  for (const mode of ["optimized","baseline"] as const) {
    for (let repeat=1; repeat<=5; repeat++) {
      for (const scenario of ["direct","transitive"] as const) {
        const {caseId,report} = await sample(service.url,mode,scenario,repeat);
        (mode==="optimized" ? optimized : baseline).push({caseId,record:contextRecord(report)});
      }
    }
  }
  const {caseId,report} = await sample(service.url,"clipped","transitive",1);
  clipped = {caseId,record:contextRecord(report)};
} finally {
  await service.close();
}

// Replay a switch to the verbose strategy, then separately test the proposed fix.
const diagnosis = diagnoseCost(optimized.map(c=>c.record),baseline.map(c=>c.record),rates);
const verification = verifyOptimization(baseline,optimized,rates,"context");
const regression = verifyOptimization(baseline.filter(c=>c.caseId===clipped.caseId),[clipped],rates,"context");
assert.deepEqual(diagnosis.issues,[]);
assert.ok(diagnosis.advice.includes("input"));
const lead = diagnosis.tools[0];
assert.equal(lead.name,"read_bundle");
assert.equal(lead.field?.name,"modules");
assert.equal(verification.verdict,"observed");
assert.equal(regression.verdict,"regression");
assert.ok(regression.deltaUsd!==null && regression.deltaUsd<0);

const payload = JSON.stringify({version:1,metering:"simulated",rates,diagnosis,verification,regression},null,2);
if (directory) {
  const records = [...optimized,...baseline,clipped].map(c=>c.record);
  const codeMap = buildCodeMap(records, process.env.SEIKOTRACE_REVISION);
  const journal = createJournal(join(directory,"runs.jsonl"));
  for (const record of records) await journal.appendRecord(record);
  const traceIds = new Map(optimized.map(c=>[c.caseId,c.record.run.traceId]));
  const cases = baseline.map(({caseId,record})=>({
    caseId,baseline:record.run.traceId,optimized:traceIds.get(caseId),
    clipped:caseId===clipped.caseId ? clipped.record.run.traceId : undefined,
  }));
  const save = (file:string, data:string)=>writeFile(join(directory,file),data+"\n",{flag:"wx",mode:0o600});
  await save("code.json",JSON.stringify(codeMap,null,2));
  await save("cases.json",JSON.stringify(cases,null,2));
  await save("rates.json",JSON.stringify(rates,null,2));
  await save("report.json",payload);
}
console.log(json ? payload : [
  "LangChain 本机实验 · 10 对成功案例和 1 次过度裁剪 · 模拟模型、Token 和费率",
  `切回全量清单后，每次运行多花 ${diagnosis.perRunDeltaUsd!.toFixed(6)} 美元。优先排查 ${lead.name}.${lead.field.name}。`,
  `按需补查后，10 对案例的费用从 ${verification.before.costUsd} 降到 ${verification.after.costUsd} 美元，两组各成功 10 次。`,
  "移除补查入口也会降低费用，但间接依赖无法追溯，业务验证失败。",
].join("\n"));
