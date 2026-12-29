// Copied into the separately installed demo service. Only synthetic inputs are used.
import {createHash} from "node:crypto";
import {writeFile} from "node:fs/promises";
import {join} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {contextRecord,createJournal} from "seikotrace";
import {buildCodeMap} from "./src/code-map.ts";
import {startService} from "./src/server.ts";
import {expected} from "./src/traffic.ts";

const [directory,revision,strategy]=process.argv.slice(2);
const journal=createJournal(join(directory,"runs.jsonl"));
const labels=[], records=[];
const service=await startService();
try {
  for (let i=1;i<=5;i++) {
    for (const scenario of ["direct","transitive"]) {
      const caseId=scenario+"-"+i;
      const mode=strategy==="clipped" && scenario==="direct" ? "optimized" : strategy;
      const response=await fetch(service.url,{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({mode,scenario}),redirect:"error",signal:AbortSignal.timeout(15000)});
      const data=await response.json();
      if (data.metering!=="simulated" || data.mode!==mode || data.scenario!==scenario ||
          ![200,422].includes(response.status)) throw Error("Unexpected service response");
      const record=contextRecord(data.report);
      // Reconcile actual answers before discarding them. Never accept an incorrect
      // answer marked successful by the application as a cheaper success.
      const accepted=response.status===200 && isDeepStrictEqual(data.outcome,expected[scenario]);
      if ((record.run.status==="ok")!==accepted) throw Error("Outcome mismatch in "+caseId);
      await journal.appendRecord(record);
      // Pin the synthetic fixture contract independently of application answers.
      // These expected objects contain only scalar fields and a path array.
      const spec=JSON.stringify(expected[scenario],Object.keys(expected[scenario]).sort());
      const contract=createHash("sha256").update(spec).digest("hex");
      labels.push({caseId,traceId:record.run.traceId,contract});
      records.push(record);
    }
  }
} finally {
  await service.close();
}

const save=(file,value)=>writeFile(join(directory,file),JSON.stringify(value)+"\n",{flag:"wx",mode:0o600});
await save("cases.json",labels);
await save("code.json",buildCodeMap(records,revision));
console.log("Collected %d local simulated LangChain runs (%s)",records.length,revision);
