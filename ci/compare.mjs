// Run from the reference checkout. The candidate supplies data, never thresholds or executable checks.
import {appendFile,readFile} from "node:fs/promises";
import {join} from "node:path";
import {checkRegression,createJournal,diagnoseCost,locateCode,parseCodeMap} from "../dist/index.js";
import {parseLocalJSON,readPrivateJSON} from "../dist/journal.js";
import {pairCases} from "../dist/case-manifest.js";

const reference=async file=>parseLocalJSON(await readFile(new URL(file,import.meta.url)));
const requireMatch=ok=>{ if (!ok) throw Error("Evidence mismatch"); };

async function load(dir,revision,ids) {
  const map=parseCodeMap(await readPrivateJSON(join(dir,"code.json")));
  requireMatch(map.revision===revision && map.traceIds.length===ids.length &&
    map.app==="bundle-agent" && map.environment==="demo" && map.name==="diagnose");
  const rows=await readPrivateJSON(join(dir,"cases.json"));
  requireMatch(Array.isArray(rows) && rows.length===ids.length);
  const labels=new Map();
  const unused=new Set(map.traceIds);
  for (const row of rows) {
    requireMatch(Object.keys(row).length===3 && typeof row.contract==="string" &&
      /^[a-f0-9]{64}$/.test(row.contract) && ids.includes(row.caseId) &&
      !labels.has(row.caseId) && unused.delete(row.traceId));
    labels.set(row.caseId,row);
  }
  const records=[];
  for await (const record of createJournal(join(dir,"runs.jsonl"),{maxBytes:8388608}).read()) {
    requireMatch(records.length<ids.length);
    records.push(record);
  }
  requireMatch(records.length===ids.length);
  return {labels,records,code:locateCode(records,map)};
}

function describe(result,left,right,rates) {
  const {before:a,after:b}=result.verification;
  const status=a.ok!==a.runs && result.status==="pass"?"inconclusive":result.status;
  const lines=["## Agent 成本检查 · "+status,"",
    "本地 LangChain 模拟计量 · "+left.code.revision.slice(0,12)+" → "+right.code.revision.slice(0,12),"",
    "| 指标 | 基准 | 候选 |","| --- | ---: | ---: |",
    "| 业务成功 | "+a.ok+"/"+a.runs+" | "+b.ok+"/"+b.runs+" |"];
  for (const [key,title] of [["costUsd","估算 USD"],["perSuccessUsd","每次成功 USD"],
    ["input","输入 Token"],["reviewBytes","重复待查字节"]]) {
    lines.push("| "+title+" | "+(a[key]??"未知")+" | "+(b[key]??"未知")+" |");
  }
  lines.push("");
  if (a.ok!==a.runs) lines.push("基准案例未全部成功，需先核对基准。");
  if (result.blockers.length) lines.push("证据缺口 "+result.blockers.join(", "));
  for (const v of result.violations) lines.push("- "+v.rule+(v.caseId?" · "+v.caseId:""));
  if (status==="fail" && !result.violations.some(v=>v.rule==="business")) {
    const tools=diagnoseCost(left.records,right.records,rates).tools;
    for (const tool of tools.slice(0,3)) {
      if (!tool.field || tool.deltaBytes<=0) continue;
      const entry=right.code.locations.find(e=>e.kind==="field" && e.name===tool.name && e.field===tool.field.name);
      if (!entry) continue;
      lines.push("", "优先排查 "+entry.name+"."+entry.field+" · 工具每次运行平均增加 "+
        tool.deltaBytes+" 重复待查字节 · examples/langchain-service/"+entry.file+":"+entry.line);
    }
  }
  return {status,text:lines.join("\n")+"\n"};
}

async function compare(args) {
  requireMatch(args.length===4);
  const [base,head,baseSHA,headSHA]=args;
  const policy=await reference("policy.json"), rates=await reference("rates.json");
  const left=await load(base,baseSHA,policy.caseIds), right=await load(head,headSHA,policy.caseIds);
  const pairs=policy.caseIds.map(caseId=>{
    const a=left.labels.get(caseId), b=right.labels.get(caseId);
    requireMatch(a.contract===b.contract);
    return {caseId,baseline:a.traceId,optimized:b.traceId};
  });
  const {before,after}=pairCases([...left.records,...right.records],pairs);
  return describe(checkRegression(before,after,rates,policy),left,right,rates);
}

try {
  const {text,status}=await compare(process.argv.slice(2));
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,text);
  process.exitCode={pass:0,fail:1,inconclusive:3}[status];
} catch {
  console.error("无法完成检查。请核对两个版本、案例集合与预期、独立运行记录、代码映射与文件权限。");
  process.exitCode=2;
}
