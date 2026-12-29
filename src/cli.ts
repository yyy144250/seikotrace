#!/usr/bin/env node
import { verify, verifyUsage, check, checkUsage } from "./verify-cli.js";
import { createJournal } from "./journal.js";
import { createContextAnalyzer, type ContextFilter } from "./aggregate.js";
import { formatContext } from "./format-context.js";

const uiUsage = "seikotrace ui [FILE ...] [--rates FILE] [--port PORT] [--demo]";
const usage = "seikotrace context FILE [--app NAME] [--environment ENV] [--operation NAME] [--from YYYY-MM-DD] [--until YYYY-MM-DD] [--json]\n" + uiUsage + "\n" + verifyUsage + "\n" + checkUsage;

async function ui(args:string[]) {
  if (args.length === 1 && args[0] === "--help") return console.log(uiUsage);
  const paths: string[] = [];
  const seen = new Set<string>();
  let port = 0, rates: string | undefined;
  for (let i=0;i<args.length;i++) {
    const flag = args[i];
    if (flag && !flag.startsWith("-")) {
      paths.push(flag);
      continue;
    }
    if (seen.has(flag)) throw new Error(uiUsage);
    seen.add(flag);
    if (flag === "--demo") continue;
    const value = args[++i];
    if (!value || value.startsWith("-")) throw new Error(uiUsage);
    if (flag === "--rates") rates = value;
    else if (flag === "--port" && /^\d{1,5}$/.test(value) && Number(value) <= 65535) port = Number(value);
    else throw new Error(uiUsage);
  }
  if (!paths.length) paths.push("./seikotrace.jsonl");
  try {
    const {startUI} = await import("./ui.js");
    const {server,url} = await startUI({paths, rates, port, demo:seen.has("--demo")});
    const stop = () => server.close();
    process.once("SIGINT",stop);
    process.once("SIGTERM",stop);
    console.log(url);
  } catch {
    throw new Error("Cannot start SeikoTrace UI");
  }
}

function date(value:string) {
  const time = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(time) ||
      new Date(time).toISOString().slice(0,10) !== value) throw new Error("Invalid UTC day");
  return time;
}

async function main(args:string[]) {
  if (args[0] === "check") {
    try { process.exitCode=await check(args.slice(1)); }
    catch {
      console.error("成本检查输入无效，请核对私有文件权限、日志、案例、价格、策略和代码清单。");
      console.error(checkUsage);
      process.exitCode=2;
    }
    return;
  }
  if (args[0] === "verify") return verify(args.slice(1));
  if (args[0] === "ui") return ui(args.slice(1));
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
    return;
  }
  const [command,path,...flags] = args;
  if (command !== "context" || !path || path.startsWith("--")) throw new Error(usage);
  const filter: ContextFilter = {};
  const seen = new Set<string>();
  for (let i=0;i<flags.length;i++) {
    const flag = flags[i];
    if (seen.has(flag)) throw new Error(usage);
    seen.add(flag);
    if (flag === "--json") continue;
    const v = flags[++i];
    if (!v || v.startsWith("--")) throw new Error(usage);
    switch (flag) {
      case "--from": filter.from=date(v); break;
      case "--until": filter.until=date(v); break;
      case "--operation": filter.operation=v; break;
      case "--app": filter.app=v; break;
      case "--environment": filter.environment=v; break;
      default: throw new Error(usage);
    }
  }
  const analyzer = createContextAnalyzer(filter);
  for await (const record of createJournal(path).read()) analyzer.add(record);
  const result = analyzer.summary();
  console.log(seen.has("--json") ? JSON.stringify(result,null,2) : formatContext(result));
}

main(process.argv.slice(2)).catch((error:unknown)=>{
  console.error(error instanceof Error ? error.message : "Context analysis failed");
  process.exitCode=1;
});
