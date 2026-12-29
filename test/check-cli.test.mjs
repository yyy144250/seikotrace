import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {createJournal} from "../dist/index.js";
import {record,rates} from "./fixtures.mjs";

const cli=(...args)=>spawnSync(process.execPath,["dist/cli.js","check",...args],{encoding:"utf8"});

test("check returns a distinct exit code for regression, malformed input and missing evidence",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"private-gate-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=name=>join(dir,name);
  const save=(name,data)=>writeFile(file(name),JSON.stringify(data),{mode:0o600});
  const rows=[await record({input:120}),await record(),await record({status:"error"})];
  for (const r of rows) await createJournal(file("log")).appendRecord(r);
  const [baseline,optimized,clipped]=rows.map(r=>r.run.traceId);
  await save("pairs",[{caseId:"a",baseline,optimized,clipped}]);
  await save("rates",rates);
  const p={version:1,minPairs:1,maxCostBps:0,caseIds:["a"]};
  const code={version:1,app:"test",environment:"dev",name:"inspect",revision:"workspace",
    traceIds:[optimized,clipped],entries:[{file:"src/tool.ts",line:18,symbol:"load",kind:"tool",name:"read"}]};
  await save("code",code);
  await save("policy",p);
  const args=[file("log"),"--cases",file("pairs"),"--rates",file("rates"),"--code",file("code"),"--policy",file("policy")];
  const success=cli(...args);
  assert.equal(success.status,0,success.stderr);
  assert.match(success.stdout,/成本检查通过[\s\S]*src\/tool.ts:18/);
  const fail=cli(...args,"--candidate","clipped","--json");
  assert.equal(fail.status,1);
  const data=JSON.parse(fail.stdout);
  assert.deepEqual(data.violations,[{rule:"business",caseId:"a"}]);
  assert.equal(data.code.locations[0].runs,1);
  assert.ok(![baseline,optimized,clipped,dir].some(v=>fail.stdout.includes(v)));
  await save("policy",{...p,minPairs:2});
  const incomplete=cli(...args,"--json");
  assert.equal(incomplete.status,3);
  assert.deepEqual(JSON.parse(incomplete.stdout).blockers,["min_pairs"]);
  for(const extra of [["--goal","cost"],["--policy",file("private")],["--json","--json"]])
    assert.equal(cli(...args,...extra).status,2);
  await save("policy",JSON.stringify(p));
  assert.equal(cli(...args).status,2);
  await save("policy",p);
  await save("code",{...code,traceIds:[baseline]});
  const invalid=cli(...args,"--json");
  assert.equal(invalid.status,2);
  assert.equal(invalid.stdout,"");
  assert.ok(!invalid.stderr.includes(dir));
  assert.equal(cli("--help").status,0);
});
