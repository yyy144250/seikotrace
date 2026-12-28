import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {start, loadLocal} from "../dist/web/app.js";

const record=JSON.parse(readFileSync("contracts/context-v1.json"));
const scope={app:"demo",environment:"test",name:"诊断"};
const hour=3600000,from=Math.floor(record.run.startedAt/hour)*hour,until=from+hour;
const bucket={from,until,runs:1000000,ok:999800,error:100,canceled:90,unknown:10,modelCalls:2000000,
  metered:2000000,input:15000000,output:5000000,cached:300000,cacheReports:70000,priced:2000000,
  costUsd:0,dropped:5};
const summary=(buckets=[bucket])=>({version:2,demo:true,scope,buckets,
  source:{from,until:from+24*hour,window:"24h"}});
const details=(query,records=[record])=>({version:1,demo:true,records,rates:[],source:{window:"detail",...query}});
const settle=()=>new Promise(resolve=>setImmediate(resolve));
async function mount(t,read) {
  const {window}=new JSDOM(readFileSync("dist/web/index.html","utf8"),{pretendToBeVisual:true});
  t.after(()=>window.close());
  const root=window.document.getElementById("root"),calls=[];
  const app=start(root,query=>{calls.push(query);return read(query);});
  await app.ready;
  const find=selector=>root.querySelector(selector);
  return {app,root,find,calls,window,click:async selector=>{find(selector).click();await settle();}};
}

test("million-run trend reads only a summary, separates unpriced calls and opens exact details",async t=>{
  const missing={...bucket,from:until,until:until+hour,priced:0,costUsd:null,dropped:0};
  const {app,find,root,click,calls,window}=await mount(t,q=>q?details(q):summary([bucket,missing]));
  assert.equal(find("h1").textContent,"运行趋势");
  assert.equal(find("#scope"),null);
  assert.match(find(".scope").textContent,/demo.*test.*诊断/);
  assert.match(find(".stats").textContent,/2,000,000/);
  assert.match(find(".stats").textContent,/已计价部分\$0\.00/);
  assert.match(find(".notice").textContent,/5 个步骤/);
  assert.equal(root.querySelectorAll(".column").length,24);
  assert.equal(root.querySelectorAll(".column[data-bucket]").length,2);
  assert.equal(root.querySelectorAll(".history tbody tr").length,2);
  assert.equal(find(".history button").id,"period-1");
  assert.equal(find("[data-run]"),null);
  await click("[data-trend=cost]");
  assert.match(find("#bar-0").title,/\$0\.00 \*/);
  assert.ok(find("#bar-1 .missing"));
  await click("[data-trend=tokens]");
  assert.match(find("#bar-0").title,/20,000,000 \*/);
  await click("[data-trend=error]");
  assert.match(find("#bar-0").title,/失败 100/);
  assert.deepEqual(calls,[undefined]);
  await click("#bar-0");
  assert.deepEqual(calls,[undefined,{from,until}]);
  assert.equal(find("h1").textContent,"运行记录");
  assert.equal(find("[data-window]"),null);
  assert.match(find(".heading").textContent,/固定时段明细/);
  assert.match(find(".heading").textContent,/明细已重新查询/);
  await click("button[data-run]");
  assert.equal(root.querySelectorAll(".turn").length,2);
  await click("#back");
  await click("[data-page=cost]");
  assert.match(find(".ledger").textContent,/mini/);
  await app.refresh();
  assert.deepEqual(calls,[undefined,{from,until},{from,until}]);
  await click("main [data-page=trends]");
  assert.equal(find("h1").textContent,"运行趋势");
  assert.equal(window.document.activeElement.id,"bar-0");
  assert.equal(find("[data-trend=error]").getAttribute("aria-pressed"),"true");
  assert.equal(calls.length,3);
});

test("oversized periods can retry a five-minute slice without reading the entire window",async t=>{
  const index=Math.floor((record.run.startedAt-from)/300000);
  const {find,click,calls,window}=await mount(t,q=>{
    if (!q) return summary();
    if (q.until-q.from>300000) throw Object.assign(Error("limit"),{window:"detail"});
    return details(q);
  });
  await click("#period-0");
  assert.match(find("[role=alert]").textContent,/10,000/);
  assert.equal(find("#slice").options.length,12);
  assert.equal(window.document.activeElement.id,"slice");
  await click("#dismiss");
  assert.equal(find("[role=alert]"),null);
  assert.equal(window.document.activeElement.id,"period-0");
  await click("#period-0");
  find("#slice").selectedIndex=index;
  await click("#retry");
  assert.deepEqual(calls.at(-1),{from:from+index*300000,until:from+(index+1)*300000});
  assert.equal(find("[role=alert]"),null);
  assert.ok(find("button[data-run]"));
  await click("nav [data-page=trends]");
  assert.equal(window.document.activeElement.id,"period-0");
});

test("wrong scope, rejected reads and failed windows cannot relabel a retained summary",async t=>{
  const {app,find,click,calls,root}=await mount(t,q=>{
    if (!q) return summary();
    if (q==="7d") throw Object.assign(Error("source"),{window:q});
    if (q==="1h") return {...summary([]),source:{window:q,from,until}};
    if (q==="24h") return {...summary(),scope:{...scope,environment:"other"}};
    return details(q,[{...record,run:{...record.run,name:"unrelated"}}]);
  });
  await click("#period-0");
  assert.match(find("[role=alert]").textContent,/上次/);
  assert.equal(find("button[data-run]"),null);
  await click('[data-window="7d"]');
  assert.equal(find(".range [aria-pressed=true]").dataset.window,"24h");
  await app.refresh();
  assert.doesNotMatch(root.textContent,/other|unrelated/);
  assert.ok(find("#bar-0"));
  await click('[data-window="1h"]');
  assert.equal(find(".range [aria-pressed=true]").dataset.window,"1h");
  assert.match(root.textContent,/当前范围没有运行/);
  assert.deepEqual(calls,[undefined,{from,until},"7d","24h","1h"]);
});

test("fixed interval inspection pauses auto refresh and rejects overlapping reads",async t=>{
  let tick,finish;
  const {app,find,click,calls,window}=await mount(t,q=>{
    if (typeof q==="object") return new Promise(resolve=>{finish=()=>resolve(details(q,[]));});
    return summary();
  });
  window.setInterval=fn=>{tick=fn;return 9;};
  await click("#auto");
  await tick();
  assert.deepEqual(calls,[undefined,"24h"]);
  await click("#bar-0");
  assert.ok(find("#period-0").disabled);
  await tick();
  await app.refresh();
  finish();
  await settle();
  assert.match(find(".empty").textContent,/没有可用明细/);
  assert.match(find("#auto").textContent,/已暂停/);
  await tick();
  assert.equal(calls.length,3);
  await click("[data-page=trends]");
  find("#bar-0").blur();
  await tick();
  assert.equal(calls.at(-1),"24h");
  await click("#auto");
});

test("local transport sends canonical bounds only and keeps authorization out of URLs",async t=>{
  const token="a".repeat(64),requests=[];
  t.mock.method(globalThis,"fetch",async(path,options)=>{
    requests.push({path,options});
    return {ok:true,status:200,json:()=>details({from,until})};
  });
  for (const invalid of [{from:-1,until},{from,until:from},{from,until:from+86400001},
    {from,until:Infinity},{from:1.1,until:10},["24h"],"detail"])
    await assert.rejects(loadLocal(token,invalid),/source/);
  await loadLocal(token,{from,until});
  assert.deepEqual(requests,[{path:"/api/snapshot?from="+from+"&until="+until,options:{
    headers:{Authorization:"Bearer "+token},cache:"no-store",credentials:"omit",redirect:"error",mode:"same-origin"}}]);
});

test("stopping automatic reads discards the in-flight result and keeps the trend controls usable",async t=>{
  let tick,finish;
  const {find,click,window}=await mount(t,q=>q?new Promise(resolve=>{finish=resolve;}):summary());
  window.setInterval=fn=>{tick=fn;return 7;};
  await click("#auto");
  const pending=tick();
  await click("#auto");
  finish(summary([]));
  await pending;
  assert.equal(find("#bar-0").disabled,false);
  assert.equal(find("[data-window]").disabled,false);
  assert.equal(find("main").getAttribute("aria-busy"),"false");
});

test("large partial totals fit a compact headline without rounding away tiny costs",async t=>{
  const a={...bucket,input:1020180447,output:0,costUsd:1404.769904999999};
  const b={...bucket,from:until,until:until+hour,costUsd:1e-12};
  const {find}=await mount(t,()=>summary([a,b]));
  assert.match(find(".stats").textContent,/≈10\.402 亿/);
  assert.match(find(".stats").textContent,/\$1,404\.77/);
  assert.match(find(".history").textContent,/\$0\.000000000001/);
});
