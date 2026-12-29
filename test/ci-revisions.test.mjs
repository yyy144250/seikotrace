import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdir,mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";

const fixture=JSON.parse(await readFile(new URL("../contracts/context-v1.json",import.meta.url)));
const {caseIds}=JSON.parse(await readFile(new URL("../ci/policy.json",import.meta.url)));
const base="a".repeat(40),head="b".repeat(40);
async function collect(dir,revision,edit=()=>{}) {
  const scope={app:"bundle-agent",environment:"demo",name:"diagnose"};
  const labels=[],records=[];
  for (const [i,caseId] of caseIds.entries()) {
    const traceId=(i+(revision===head?100:1)).toString(16).padStart(32,"0");
    const sample=structuredClone(fixture);
    Object.assign(sample.run,scope,{traceId});
    for (const s of sample.run.spans) if (s.kind==="model")
      Object.assign(s,{provider:"openai",model:"demo-mini"});
    labels.push({caseId,traceId,contract:"3".repeat(64)});
    records.push(sample);
  }
  const code={version:1,...scope,revision,traceIds:labels.map(l=>l.traceId),
    entries:[{kind:"tool",name:"lookup",file:"src/check.ts",line:1,symbol:"lookup"}]};
  edit({labels,records,code});
  await mkdir(dir,{recursive:true,mode:0o700});
  const save=(name,data)=>writeFile(join(dir,name),data+"\n",{mode:0o600});
  await save("runs.jsonl",records.map(r=>JSON.stringify(r)).join("\n"));
  await save("cases.json",JSON.stringify(labels.reverse()));
  await save("code.json",JSON.stringify(code));
}

test("compare isolated revisions against the reference policy, never a candidate verdict",async t=>{
  const tmp=await mkdtemp(join(tmpdir(),"trace-ci-"));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const left=join(tmp,"base"),right=join(tmp,"head");
  await collect(left,base);
  await writeFile(join(tmp,"policy.json"),"{}");
  async function check(edit,status,pattern) {
    await collect(right,head,edit);
    const r=spawnSync(process.execPath,["ci/compare.mjs",left,right,base,head],{
      encoding:"utf8",env:{GITHUB_STEP_SUMMARY:join(tmp,"summary")}});
    assert.equal(r.status,status,r.stdout+r.stderr);
    if (pattern) assert.match(r.stdout,pattern);
    assert.ok(!r.stdout.includes(tmp) && !r.stderr.includes(tmp));
  }
  await check(undefined,0,/10\/10/);
  await writeFile(join(right,"policy.json"),'{"maxCostBps":999999}');
  await check(({records})=>{records[0].run.spans[2].usage.input*=100;},1,/case_cost · direct-1/);
  await check(({records})=>{records[0].run.status="error";},1,/business · direct-1/);
  await check(({records})=>{delete records[0].run.spans[2].usage;},3,/incomplete_cost/);
  await check(({code})=>{code.revision=base;},2);
  await check(({code})=>{code.traceIds.pop();},2);
  await check(({records})=>records.push(records[0]),2);
  await check(({labels})=>labels.pop(),2);
  await check(({labels})=>{labels[0].contract="f".repeat(64);},2);
  await check(({labels})=>{labels[1].caseId=labels[0].caseId;},2);
  await check(({code,records,labels})=>{
    code.traceIds[0]=records[0].run.traceId=labels[0].traceId="1".padStart(32,"0");
  },2);
  await collect(left,base,({records})=>{records[0].run.status="error";});
  await check(undefined,3,/基准案例/);
  const summary=await readFile(join(tmp,"summary"),"utf8");
  assert.match(summary,/Agent 成本检查 · pass/);
  assert.doesNotMatch(summary,/[a-f0-9]{32}/);
});
