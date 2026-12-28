#!/usr/bin/env node
import { createJournal } from "./journal.js";
import { createContextAnalyzer, type ContextFilter } from "./aggregate.js";
import { formatContext } from "./format-context.js";

const usage = "seikotrace context FILE [--app NAME] [--environment ENV] [--operation NAME] [--from YYYY-MM-DD] [--until YYYY-MM-DD] [--json]";

function date(value:string) {
  const time = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(time) ||
      new Date(time).toISOString().slice(0,10) !== value) throw new Error("Invalid UTC day");
  return time;
}

async function main(args:string[]) {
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
