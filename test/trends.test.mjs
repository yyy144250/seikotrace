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

// Leave eleven empty buckets on either side of the pair. A sparse-array index
// would open the wrong interval for the record at the start of the second half.
function paired(before={},after={}) {
  const base={from,until,runs:20,ok:20,error:0,canceled:0,unknown:0,modelCalls:20,
    metered:20,input:2000,output:400,cached:1000,cacheReports:20,priced:20,costUsd:10,dropped:0};
  return {...summary([{...base,from:from-hour,until:from,...before},{...base,...after}]),
    source:{window:"24h",from:from-12*hour,until:from+12*hour}};
}

test("cost insight uses only summary data, then opens the peak bucket on the cost page",async t=>{
  const {find,click,calls,window}=await mount(t,q=>q?details(q):paired({},{costUsd:15,input:4000}));
  assert.match(find("[data-insight=increase]").textContent,/费用上涨 50%/);
  assert.match(find(".insight h3").textContent,/每次运行费用/);
  assert.match(find(".insight .caption").textContent,/输入.*100 Token.*200 Token.*上下文/);
  assert.match(find(".insight table").textContent,/\$10\.00.*\$15\.00.*\+\$5\.00/);
  assert.equal(find("#cost-evidence").dataset.bucket,"12");
  await click(".insight summary");
  assert.equal(find(".insight details").open,true);
  assert.deepEqual(calls,[undefined]);
  await click("#cost-evidence");
  assert.deepEqual(calls,[undefined,{from,until}]);
  assert.equal(find("h1").textContent,"费用分析");
  assert.match(find(".breakdown").textContent,/mini/);
  await click("main [data-page=trends]");
  assert.equal(window.document.activeElement.id,"cost-evidence");
  assert.equal(calls.length,2);
});

test("insight distinguishes volume, unit, zero base, declines and missing evidence",async t=>{
  let data=paired({},{runs:40,ok:40,costUsd:20});
  const {app,find}=await mount(t,()=>data);
  assert.match(find(".insight h3").textContent,/业务运行次数/);
  for (const [before,after,status,text] of [
    [{},{costUsd:5},"decrease",/费用下降 50%/],
    [{},{},"stable",/费用平稳/],
    [{costUsd:0},{},"increase",/费用上涨/],
    [{},{runs:9,ok:9},"insufficient",/样本不足/],
    [{},{dropped:1},"partial",/记录不全/],
    [{},{priced:0,costUsd:null},"partial",/计价不全/],
    [{},{metered:10,cacheReports:10,priced:10},"partial",/用量不全/],
  ]) {
    data=paired(before,after);
    await app.refresh();
    const panel=find("[data-insight="+status+"]");
    assert.match(panel.textContent,text);
    assert.doesNotMatch(panel.textContent,/undefined|NaN|Infinity|∞/);
    if (before.costUsd===0) assert.doesNotMatch(find(".insight-badge").textContent,/%/);
    if (status==="partial" || status==="insufficient") {
      assert.equal(find(".insight table"),null);
      assert.doesNotMatch(panel.textContent,/费用上涨|费用下降|费用平稳/);
    }
  }
});

test("unpriced evidence retains cost navigation across a capacity retry",async t=>{
  const {find,click,calls,window}=await mount(t,q=>{
    if (!q) return paired({},{priced:0,costUsd:null});
    if (q.until-q.from>300000) throw Error("limit");
    return details(q);
  });
  await click("#cost-evidence");
  assert.equal(find("#slice").options.length,12);
  find("#slice").selectedIndex=Math.floor((record.run.startedAt-from)/300000);
  await click("#retry");
  assert.equal(find("h1").textContent,"费用分析");
  assert.equal(calls.length,3);
  await click("nav [data-page=trends]");
  assert.equal(window.document.activeElement.id,"cost-evidence");
});

test("focusing evidence or expanding the calculation pauses automatic reads",async t=>{
  let tick;
  const {find,click,calls,window}=await mount(t,()=>paired({dropped:1},{}));
  window.setInterval=fn=>{tick=fn;return 9;};
  await click("#auto");
  const button=find("#cost-evidence");
  assert.equal(button.dataset.bucket,"11");
  button.focus();
  await tick();
  button.blur();
  await click(".insight summary");
  await tick();
  assert.deepEqual(calls,[undefined]);
  await click(".insight summary");
  await tick();
  assert.deepEqual(calls,[undefined,"24h"]);
  await click("#auto");
});

test("unit-cost leads include model calls, output and cache share only when reported",async t=>{
  let data=paired();
  const {app,find}=await mount(t,()=>data);
  for (const [metrics,tip] of [
    [{modelCalls:40,metered:40,priced:40},/模型调用.*1 次.*2 次.*重试/],
    [{output:800},/输出.*20 Token.*40 Token.*回答长度/],
    [{cached:600},/缓存读取占比.*50%.*30%.*提示词/],
    [{cached:600,cacheReports:19},/按模型和步骤/],
  ]) {
    data=paired({},{...metrics,costUsd:20});
    await app.refresh();
    assert.match(find(".insight .caption").textContent,tip);
  }
});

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

function diagnosisSource(change=()=>{}) {
  const metrics={modelCalls:40,metered:40,priced:40,cacheReports:40,
    input:4400,output:440,cached:800,costUsd:0.00976};
  return q=>{
    if (!q || q==="24h") return paired(metrics,metrics);
    const records=Array.from({length:20},(_,i)=>{
      const item=structuredClone(record);
      item.run.traceId=(q.from+i).toString(16).padStart(32,"0");
      item.run.startedAt=q.from<from?from-hour+i:from+i;
      return item;
    });
    const data={...details(q,records),rates:[{provider:"demo",model:"mini",input:2,cached:1,output:4}]};
    change(data,q);
    return data;
  };
}

test("on-demand cost attribution reads exactly two fixed ranges and drops stale results on refresh",async t=>{
  const {find,click,calls,window}=await mount(t,diagnosisSource());
  assert.deepEqual(calls,[undefined]);
  await click("#drivers");
  assert.deepEqual(calls.slice(1),[{from:from-12*hour,until:from},{from,until:from+12*hour}]);
  assert.equal(window.document.activeElement.id,"cost-diagnosis");
  assert.match(find("#cost-diagnosis").textContent,/总费用持平/);
  assert.equal(find("#drivers").getAttribute("aria-expanded"),"true");
  await click("#drivers");
  assert.equal(window.document.activeElement.id,"drivers");
  await click("#drivers");
  await click("#refresh");
  assert.equal(find("#cost-diagnosis"),null);
});

test("changed prices, late arrivals, detail errors and shifted buckets cannot explain an old chart",async t=>{
  for (const change of [
    d=>d.records.pop(),
    d=>d.records[0].run.startedAt-=hour,
    d=>d.records[1].run.spans[2].usage.input++,
    (d,q)=>{if(q.from===from)d.rates.push({...d.rates[0],model:"unused"});},
    ()=>{throw Error("limit");},
  ]) {
    const {find,click}=await mount(t,diagnosisSource(change));
    await click("#drivers");
    assert.match(find("#cost-diagnosis [role=alert]").textContent,/不一致|缩短时间/);
    assert.equal(find(".diagnosis"),null);
    assert.ok(find(".insight table"));
  }
});
