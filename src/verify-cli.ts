import { lstat } from "node:fs/promises";
import { pairCases } from "./case-manifest.js";
import type { ContextRecord } from "./context-record.js";
import { validateRates, type Rate } from "./cost.js";
import { createJournal, readPrivateJSON } from "./journal.js";
import { verifyOptimization, type OptimizationResult } from "./verification.js";

export const verifyUsage = "seikotrace verify FILE [FILE ...] --cases FILE --rates FILE [--goal cost|context] [--candidate optimized|clipped] [--json]";

function options(args:string[]) {
  const paths:string[] = [], flags = new Map<string,string>();
  for (let i=0;i<args.length;i++) {
    const flag = args[i];
    if (flag && !flag.startsWith("-")) {
      paths.push(flag);
      continue;
    }
    if (flags.has(flag) || !["--json","--cases","--rates","--goal","--candidate"].includes(flag))
      throw new Error(verifyUsage);
    const value = flag==="--json" ? "true" : args[++i];
    if (!value || value.startsWith("-")) throw new Error(verifyUsage);
    flags.set(flag,value);
  }
  const cases = flags.get("--cases"), rates = flags.get("--rates");
  const goal = flags.get("--goal") ?? "cost", candidate = flags.get("--candidate") ?? "optimized";
  if (!paths.length || paths.length>16 || !cases || !rates ||
      (goal!=="cost" && goal!=="context") || (candidate!=="optimized" && candidate!=="clipped"))
    throw new Error(verifyUsage);
  return {paths,cases,rates,goal,candidate,json:flags.has("--json")} as const;
}

async function records(paths:string[]) {
  let remaining = 32*1024*1024;
  const rows:ContextRecord[] = [];
  for (const path of paths) {
    const info = await lstat(path);
    if (!info.isFile() || !info.size || info.size>remaining) throw new Error("Invalid journal shard");
    remaining -= info.size;
    for await (const record of createJournal(path,{maxBytes:info.size}).read()) {
      if (rows.length>=10000) throw new Error("Too many records");
      rows.push(record);
    }
  }
  return rows;
}

function format(report:OptimizationResult) {
  const verdict = {
    observed:"本批案例达到验证目标",
    regression:"出现业务回退",
    inconclusive:"证据不足，暂不能确认优化",
    not_observed:"本批案例未达到验证目标",
  };
  const {before:a,after:b} = report;
  const money = (n:number|null)=>n===null ? "未知" : "$"+Number(n.toPrecision(10));
  const lines = [verdict[report.verdict]+" · "+(report.goal==="context" ? "上下文与费用" : "费用"),
    `业务成功 ${a.ok}/${a.runs} → ${b.ok}/${b.runs}`,
    `总费用 ${money(a.costUsd)} → ${money(b.costUsd)}`,
    `每次成功成本 ${money(a.perSuccessUsd)} → ${money(b.perSuccessUsd)}`];
  if (report.goal==="context") lines.push(
    `重复字节 ${a.reviewBytes ?? "未知"} → ${b.reviewBytes ?? "未知"}`,
    `发送字节 ${a.sentBytes ?? "未知"} → ${b.sentBytes ?? "未知"}`);
  if (report.blockers.length) lines.push("需核对 "+report.blockers.join(" / "));
  return lines.join("\n");
}

export async function verify(args:string[]) {
  if (args.length===1 && args[0]==="--help") return console.log(verifyUsage);
  const opts = options(args);
  const manifest = await readPrivateJSON(opts.cases);
  if (!Array.isArray(manifest)) throw new Error("Expected a case array");
  const rates = await readPrivateJSON(opts.rates) as Rate[];
  validateRates(rates);
  if (rates.some(r=>Object.keys(r).length!==5)) throw new Error("Unexpected rate fields");
  let rows:ContextRecord[];
  try { rows = await records(opts.paths); }
  catch { throw new Error("Cannot read complete journals"); }
  const {before,after} = pairCases(rows,manifest,opts.candidate);
  const report = verifyOptimization(before,after,rates,opts.goal);
  console.log(opts.json ? JSON.stringify(report,null,2) : format(report));
}
