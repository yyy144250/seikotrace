import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {appendFile,chmod,mkdtemp,rm,symlink,truncate,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {pairCases} from "../dist/case-manifest.js";
import {createJournal,verifyOptimization} from "../dist/index.js";
import {record,rates} from "./fixtures.mjs";

async function fixture() {
  const rows = await Promise.all([record({input:100,text:"long"}),record(),record({status:"error"}),
    record({input:100,text:"long"}),record()]);
  const ids = rows.map(r=>r.run.traceId);
  const cases = [
    {caseId:"a",baseline:ids[0],optimized:ids[1],clipped:ids[2]},
    {caseId:"b",baseline:ids[3],optimized:ids[4]},
  ];
  return {rows,cases};
}

test("pair only explicit cases, independently of time, order and unrelated logs",async()=>{
  const {rows,cases} = await fixture();
  const records = [await record({app:"other"}),...rows.slice().reverse()];
  const {before,after} = pairCases(records,JSON.stringify(cases));
  assert.deepEqual(before,[{caseId:"a",record:rows[0]},{caseId:"b",record:rows[3]}]);
  assert.deepEqual(after,[{caseId:"a",record:rows[1]},{caseId:"b",record:rows[4]}]);
  const subset = pairCases(records,cases,"clipped");
  assert.deepEqual(subset.before,[before[0]]);
  assert.deepEqual(subset.after,[{caseId:"a",record:rows[2]}]);
  assert.equal(pairCases(records,[cases[1]]).before.length,1);
  rows[0].run.name = "changed";
  assert.equal(before[0].record.run.name,"inspect");
  assert.throws(()=>pairCases(rows,cases));
});

test("reject replays, unknown references and ambiguous or oversized manifests",async()=>{
  const {rows,cases} = await fixture();
  const [a,b] = cases;
  let reads = 0;
  for (const input of [
    [],{},[null],[a,a],Array(501).fill(a),[a,{...b,caseId:a.caseId}],[a,{...b,optimized:a.clipped}],
    [{...b,optimized:b.baseline}],[{...a,caseId:a.baseline}],[{...a,extra:"private"}],
    [{...a,clipped:"f".repeat(32)}],[{...a,clipped:undefined}],[{...a,caseId:"sk-private"}],
    [{...a,get optimized(){reads++;return a.optimized;}}], " ".repeat(1048576)+JSON.stringify([a]),
    JSON.stringify([a]).replace('"caseId"', '"caseId":"private","ca\\u0073eId"'),
  ]) assert.throws(()=>pairCases(rows,input),/Invalid case/);
  assert.equal(reads,0);
  assert.throws(()=>pairCases(rows,[b],"clipped"));
  assert.throws(()=>pairCases(rows,cases,"unknown"));
  assert.throws(()=>pairCases([...rows,rows[0]],cases));
  assert.throws(()=>pairCases(Array(10001).fill(rows[0]),cases));
  for (const row of rows.slice(0,2))
    row.run.spans.find(s=>s.kind==="model").requestId="12345678-1234-1234-1234-123456789abc";
  assert.throws(()=>pairCases(rows,cases));
});

const cli = (...args)=>spawnSync(process.execPath,["dist/cli.js","verify",...args],{encoding:"utf8"});
const save = (path,data)=>writeFile(path,JSON.stringify(data),{mode:0o600});

test("verify over two private journals returns the SDK result and no raw identifiers",async t=>{
  const dir = await mkdtemp(join(tmpdir(),"private-check-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {rows,cases} = await fixture();
  const [one,two,list,prices] = ["1","2","cases","rates"].map(name=>join(dir,name));
  for (const [i,row] of rows.entries()) await createJournal(i%2 ? two : one).appendRecord(row);
  await save(list,cases);
  await save(prices,rates);
  const args = [one,two,"--cases",list,"--rates",prices,"--goal","context"];
  for (const candidate of ["optimized","clipped"]) {
    const flags = candidate==="optimized" ? args : [...args,"--candidate","clipped"];
    const result = cli(...flags,"--json");
    assert.equal(result.status,0,result.stderr);
    const {before,after} = pairCases(rows,cases,candidate);
    assert.deepEqual(JSON.parse(result.stdout),verifyOptimization(before,after,rates,"context"));
    assert.doesNotMatch(result.stdout,/traceId|toolId|private|[a-f0-9]{32}/);
    assert.match(cli(...flags).stdout,candidate==="optimized" ? /达到验证目标/ : /业务回退/);
  }
  const bad = (...flags)=>{
    const result = cli(...flags);
    assert.equal(result.status,1);
    assert.equal(result.stdout,"");
    assert.doesNotMatch(result.stderr,/private|[a-f0-9]{32}/i);
  };
  for (const suffix of [["--goal","cost"],["--candidate","bad"],["--json","--json"],["--foo"],
    Array(15).fill(one),[one],[join(dir,"missing")]]) bad(...args,...suffix);
  await chmod(list,0o644);
  bad(...args);
  await chmod(list,0o600);
  await symlink(list,list+".link");
  bad(one,two,"--cases",list+".link","--rates",prices);
  await truncate(list,1048577);
  bad(...args);
  await writeFile(list,JSON.stringify(cases).replace('"caseId"','"caseId":"private","caseId"'));
  bad(...args);
  await save(list,cases);
  await save(prices,[{...rates[0],private:1}]);
  bad(...args);
  await save(prices,rates);
  await appendFile(two,"private");
  bad(...args);
});
