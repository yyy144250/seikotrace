import { lstat } from "node:fs/promises";
import { checkRegression, type RegressionCheck } from "./regression.js";
import { locateCode, type CodeLocations } from "./locations.js";
import { pairCases } from "./case-manifest.js";
import type { ContextRecord } from "./context-record.js";
import { validateRates, type Rate } from "./cost.js";
import { createJournal, readPrivateJSON } from "./journal.js";
import { verifyOptimization, type OptimizationResult } from "./verification.js";

export const verifyUsage = "seikotrace verify FILE [FILE ...] --cases FILE --rates FILE [--goal cost|context] [--candidate optimized|clipped] [--json]";

export const checkUsage = "seikotrace check FILE [FILE ...] --cases FILE --rates FILE --policy FILE [--code FILE] [--candidate optimized|clipped] [--json]";

function options(args:string[],checking:boolean) {
  const allowed=["--json","--cases","--rates","--candidate",...(checking?["--policy","--code"]:["--goal"])];
  const paths:string[] = [], flags = new Map<string,string>();
  for (let i=0;i<args.length;i++) {
    const flag = args[i];
    if (flag && !flag.startsWith("-")) {
      paths.push(flag);
      continue;
    }
    if (flags.has(flag) || !allowed.includes(flag))
      throw new Error(verifyUsage);
    const value = flag==="--json" ? "true" : args[++i];
    if (!value || value.startsWith("-")) throw new Error(verifyUsage);
    flags.set(flag,value);
  }
  const cases = flags.get("--cases"), rates = flags.get("--rates");
  const goal = flags.get("--goal") ?? "cost", candidate = flags.get("--candidate") ?? "optimized";
  const policy=flags.get("--policy"),code=flags.get("--code");
  if ((checking && !policy) || !paths.length || paths.length>16 || !cases || !rates ||
      (goal!=="cost" && goal!=="context") || (candidate!=="optimized" && candidate!=="clipped"))
    throw new Error(verifyUsage);
  return {paths,cases,rates,goal,candidate,policy,code,json:flags.has("--json")} as const;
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

function summary(report:OptimizationResult) {
  const {before:a,after:b} = report;
  const money = (n:number|null)=>n===null ? "未知" : "$"+Number(n.toPrecision(10));
  return [
    `业务成功 ${a.ok}/${a.runs} → ${b.ok}/${b.runs}`,
    `总费用 ${money(a.costUsd)} → ${money(b.costUsd)}`,
    `每次成功成本 ${money(a.perSuccessUsd)} → ${money(b.perSuccessUsd)}`];
}

function format(report:OptimizationResult) {
  const verdict = {
    observed:"本批案例达到验证目标",
    regression:"出现业务回退",
    inconclusive:"证据不足，暂不能确认优化",
    not_observed:"本批案例未达到验证目标",
  };
  const {before:a,after:b} = report;
  const lines = [verdict[report.verdict]+" · "+(report.goal==="context" ? "上下文与费用" : "费用"),...summary(report)];
  if (report.goal==="context") lines.push(
    `重复字节 ${a.reviewBytes ?? "未知"} → ${b.reviewBytes ?? "未知"}`,
    `发送字节 ${a.sentBytes ?? "未知"} → ${b.sentBytes ?? "未知"}`);
  if (report.blockers.length) lines.push("需核对 "+report.blockers.join(" / "));
  return lines.join("\n");
}

async function inputs(args:string[],checking:boolean) {
  const opts = options(args,checking);
  const manifest = await readPrivateJSON(opts.cases);
  if (!Array.isArray(manifest)) throw new Error("Expected a case array");
  const rates = await readPrivateJSON(opts.rates) as Rate[];
  validateRates(rates);
  if (rates.some(r=>Object.keys(r).length!==5)) throw new Error("Unexpected rate fields");
  let rows:ContextRecord[];
  try { rows = await records(opts.paths); }
  catch { throw new Error("Cannot read complete journals"); }
  const {before,after} = pairCases(rows,manifest,opts.candidate);
  return {opts,before,after,rates};
}

export async function verify(args:string[]) {
  if (args.length===1 && args[0]==="--help") return console.log(verifyUsage);
  const {opts,before,after,rates}=await inputs(args,false);
  const report = verifyOptimization(before,after,rates,opts.goal);
  console.log(opts.json ? JSON.stringify(report,null,2) : format(report));
}

type CheckResult=RegressionCheck & {code?:CodeLocations};

function checkText(result:CheckResult) {
  const title={pass:"成本检查通过",fail:"发现回退",inconclusive:"证据不足"};
  const labels={business:"业务回退",total_cost:"总费用超限",success_cost:"每次成功成本超限",
    input:"输入超限",review:"重复字节超限",case_cost:"案例费用超限"};
  const lines=[title[result.status],...summary(result.verification)];
  for (const item of result.violations)
    lines.push(labels[item.rule]+("caseId" in item?" "+item.caseId:""));
  if (result.blockers.length) lines.push("需核对 "+result.blockers.join(" / "));
  if (result.code) {
    const {revision,locations,missing}=result.code;
    lines.push(`代码版本 ${revision}，匹配 ${locations.length} 项，未定位 ${missing.length} 项`);
    for (const row of locations.slice(0,5)) {
      const name=row.kind==="field"?row.name+"."+row.field:row.name;
      lines.push(`${row.kind} ${name}  ${row.file}:${row.line}  ${row.symbol}`);
    }
  }
  return lines.join("\n");
}

async function readObject(path:string) {
  const value=await readPrivateJSON(path);
  if (!value || typeof value!=="object" || Array.isArray(value)) throw new TypeError("Expected JSON object");
  return value;
}

export async function check(args:string[]) {
  if (args.length===1 && args[0]==="--help") {
    console.log(checkUsage+"\nExit codes: 0 pass, 1 regression, 2 invalid input, 3 inconclusive.");
    return 0;
  }
  const {opts,before,after,rates}=await inputs(args,true);
  const result:CheckResult=checkRegression(before,after,rates,await readObject(opts.policy!));
  if (opts.code) result.code=locateCode(after.map(c=>c.record),await readObject(opts.code));
  console.log(opts.json?JSON.stringify(result,null,2):checkText(result));
  return {pass:0,fail:1,inconclusive:3}[result.status];
}
