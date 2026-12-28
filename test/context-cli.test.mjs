import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp,rm,appendFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createJournal,formatContext,formatContextComparison,compareContext,analyzeContext} from "../dist/index.js";
import {record,rates} from "./fixtures.mjs";

const cli = (...args)=>spawnSync(process.execPath,["dist/cli.js","context",...args],{encoding:"utf8"});
test("read an explicit local journal, filter UTC days, and refuse to print partial results",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"context-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,"private-path");
  const file=createJournal(path);
  await file.append(await record());
  await file.append(await record({at:86400000}));
  const answer=cli(path,"--from","1970-01-01","--until","1970-01-02","--json");
  assert.equal(answer.status,0);
  assert.equal(JSON.parse(answer.stdout).runs,1);
  assert.doesNotMatch(answer.stdout,/traceId|toolId|private-path/);
  assert.match(cli(path).stdout,/共 2 次运行/);
  for (const flags of [["--from","2025-02-29"],["--environment"],["--json","--json"],["--all"]])
    assert.equal(cli(path,...flags).status,1);
  await appendFile(path,"private-bad-data\n");
  const bad=cli(path);
  assert.equal(bad.status,1);
  assert.equal(bad.stdout,"");
  assert.doesNotMatch(bad.stderr,/private/);
});

test("reports keep absent traffic distinct from zero and show lost outcomes",async()=>{
  assert.match(formatContext(analyzeContext([])),/没有匹配/);
  assert.match(formatContext(analyzeContext([await record({preparedOnly:true})])),/无法判断/);
  const pair = r=>[{caseId:"scenario",record:r}];
  const c=compareContext(pair(await record()),pair(await record({status:"error"})),rates);
  assert.match(formatContextComparison(c),/业务回退/);
});
