import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { compareContext, contextRecord, createJournal, formatContext, formatContextComparison,
  type ContextCase } from "seikotrace";
import { collectTraffic } from "./traffic.ts";
import { rates } from "./diagnose.ts";

const args = process.argv.slice(2);
const json = args[0] === "--json";
if (json) args.shift();
if (args.length && (args.length !== 2 || args[0] !== "--save" || !args[1]))
  throw new Error("Usage: npm run context -- [--json] [--save NEW_DIRECTORY]");

const directory = args[1];
// Do not overwrite an existing experiment or combine its records with this one.
if (directory) await mkdir(directory,{mode:0o700});
const samples = await collectTraffic();
type Mode = keyof typeof samples;

async function cases(mode: Mode): Promise<ContextCase[]> {
  const batch = samples[mode];
  if (!directory) return batch.map(({caseId,report})=>({caseId,record:contextRecord(report)}));
  const path = join(directory,mode+".jsonl");
  const journal = createJournal(path);
  for (const s of batch) await journal.append(s.report);
  const ids = new Map(batch.map(s=>[s.report.run.traceId,s.caseId]));
  const results: ContextCase[] = [];
  for await (const record of createJournal(path).read()) {
    const caseId = ids.get(record.run.traceId);
    assert(caseId);
    results.push({caseId,record});
    ids.delete(record.run.traceId);
  }
  assert.equal(ids.size,0);
  return results;
}

const baseline = await cases("baseline");
const comparison = compareContext(baseline,await cases("optimized"),rates);
const regression = compareContext(baseline.filter(s=>s.caseId.startsWith("transitive-")),await cases("clipped"),rates);
assert.equal(comparison.verdict,"observed");
assert.equal(regression.verdict,"regression");
assert.equal(regression.business.quality.regressed.length,3);
const {before,after} = comparison;
const text = [
  "依赖体积诊断 · 21 次独立运行 · 本机模拟模型、Token 与价格",
  `优先检查 ${before.tools[0].name} 的 ${before.tools[0].fields[0].name} 字段。全量清单改为摘要，间接依赖保留查明细的入口。`,
  "修改前\n"+formatContext(before),
  "修改后\n"+formatContext(after),
  "相同案例对照 · 包括三次原始证据不足的失败\n"+formatContextComparison(comparison),
  "反例 · 只裁剪内容并移除补查入口\n"+formatContextComparison(regression),
].join("\n\n");
const payload = JSON.stringify({version:1,metering:"simulated",rates,comparison,regression},null,2);
if (directory) {
  const options = {flag:"wx",mode:0o600};
  await writeFile(join(directory,"context.json"),payload+"\n",options);
  await writeFile(join(directory,"context.txt"),text+"\n",options);
}
console.log(json ? payload : text);
