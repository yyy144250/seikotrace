import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {start, loadLocal} from "../dist/web/app.js";
import {html} from "../dist/web/ui.js";
import {buckets} from "../dist/web/history.js";

const fixture=JSON.parse(readFileSync("contracts/context-v1.json"));
const data=(rows=[fixture])=>({version:1,records:rows,demo:true,rates:[]});
async function mount(get=()=>data()) {
  const dom=new JSDOM(readFileSync("dist/web/index.html","utf8"));
  const root=dom.window.document.querySelector("#root");
  const app=start(root,get);
  await app.ready;
  return {root,app,dom,click:s=>root.querySelector(s).click()};
}
test("local overview scopes, measures, dates and empty windows",async()=>{
  const extra=structuredClone(fixture);
  extra.run.traceId="a".repeat(32);
  extra.run.app="billing";
  const {root,click,dom}=await mount(()=>data([fixture,extra]));
  assert.match(root.textContent,/模拟计量/);
  assert.equal(root.querySelectorAll(".column").length,1);
  assert.match(root.textContent,/242/);
  assert.match(root.textContent,/36 B/);
  assert.match(root.textContent,/未计价/);
  const pick=root.querySelector("#scope");
  pick.selectedIndex=1;
  pick.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  assert.match(root.querySelector(".scope").textContent,/billing/);
  click("[data-series=time]");
  assert.match(root.textContent,/耗时 \(ms\)/);
  click("[data-days='1']");
  assert.match(root.textContent,/当前范围没有运行/);
  click("[data-days='0']");
  assert.equal(root.querySelectorAll(".column").length,1);
});
test("unsafe text, absent token, empty file and invalid updates",async()=>{
  assert.equal(String(html`<b>${["<script>","&"]}</b>`),"<b>&lt;script&gt;&amp;</b>");
  await assert.rejects(loadLocal(""),/auth/);
  let value=data([]);
  const {app,root}=await mount(()=>value);
  assert.match(root.textContent,/还没有运行/);
  value=data();
  await app.refresh();
  value=data([fixture,fixture]);
  await app.refresh();
  assert.match(root.querySelector("[role=alert]").textContent,/上次/);
  assert.match(root.textContent,/36 B/);
});

test("filter results, search trace labels, page through history and return",async()=>{
  const rows=Array.from({length:24},(_,i)=>{
    const item=structuredClone(fixture);
    Object.assign(item.run,{traceId:(i+1).toString(16).repeat(2).padStart(32,"0"), status:i?"ok":"error"});
    return item;
  });
  const {root,click,dom}=await mount(()=>data(rows));
  click("nav [data-page=runs]");
  assert.equal(root.querySelectorAll("tbody tr").length,20);
  click("[data-index='1']");
  assert.equal(root.querySelectorAll("tbody tr").length,4);
  const input=root.querySelector("#query");
  input.value="lookup";
  input.dispatchEvent(new dom.window.Event("input",{bubbles:true}));
  const select=root.querySelector("#status");
  select.value="error";
  select.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  assert.equal(root.querySelectorAll("tbody tr").length,1);
  click("[data-page=overview]");
  click(".link[data-page=runs]");
  assert.equal(root.querySelector("#query").value,"lookup");
});

test("drill down into the real event sequence and return to the same row",async()=>{
  const {root,click,dom}=await mount();
  click(".column");
  assert.match(root.textContent,/跨请求 18 B · 同次重复 18 B/);
  assert.equal(root.querySelectorAll(".span").length,4);
  assert.equal(root.querySelectorAll(".turn").length,2);
  click("#back");
  click("[data-page=runs]");
  click("tbody td");
  root.querySelector("#back").dispatchEvent(new dom.window.KeyboardEvent("keydown",{key:"Escape",bubbles:true}));
  assert.equal(dom.window.document.activeElement.dataset.run,fixture.run.traceId);
  assert.equal(root.querySelector("h1").textContent,"运行记录");
});

test("tool evidence separates repetition, loose samples and unobserved bytes",async()=>{
  const gap=structuredClone(fixture);
  delete gap.flow.transport;
  const {root,click}=await mount();
  click(".hot .link");
  assert.match(root.textContent,/跨请求携带18 B/);
  assert.match(root.textContent,/同次重复18 B/);
  assert.match(root.querySelector("tbody").textContent,/rows27 B\s*18 B/);
  click(".sample");
  assert.equal(root.querySelectorAll(".turn").length,2);
  click("#back");
  assert.equal(root.querySelector("#tool").value,"lookup");
  const missing=await mount(()=>data([gap]));
  missing.click("[data-page=context]");
  assert.match(missing.root.textContent,/待补证据/);
  assert.match(missing.root.querySelectorAll(".stat")[1].textContent,/—/);
});

const rates=[{provider:"demo",model:"mini",input:2,cached:1,output:4}];
test("ledger attributes every model call once and distinguishes unknowns from zero",async()=>{
  const {root,click}=await mount(()=>({...data(),rates}));
  click("[data-page=cost]");
  assert.match(root.textContent,/\$0\.000488/);
  assert.match(root.querySelector(".ledger").textContent,/mini/);
  click("[data-dimension=stages]");
  assert.match(root.querySelector(".ledger").textContent,/check/);
  assert.equal(root.querySelectorAll(".ledger:first-child tbody tr")[0].children[1].textContent,"2 / 2");
  const other=structuredClone(fixture);
  delete other.run.spans[2].usage.cached;
  const partial=await mount(()=>({...data([other]),rates}));
  partial.click("[data-page=cost]");
  assert.match(partial.root.textContent,/1 次缺少缓存拆分/);
  assert.match(partial.root.textContent,/每次成功成本—/);
  const zero=await mount(()=>({...data(),rates:[{...rates[0],input:0,cached:0,output:0}]}));
  zero.click("[data-page=cost]");
  assert.match(zero.root.textContent,/每次成功成本\$0.00/);
  const none=await mount();
  none.click("[data-page=cost]");
  assert.match(none.root.textContent,/--rates rates.json/);
});

test("comparison requires two independent runs, explicit consent and sufficient evidence",async()=>{
  const after=structuredClone(fixture);
  after.run.traceId="b".repeat(32);
  const {dom,click,root,app}=await mount(()=>({...data([fixture,after]),rates}));
  click(".column");
  click("[data-side=after]");
  function choose(id,value) {
    const el=root.querySelector(id);
    el.value=value;
    el.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  }
  choose("#before",after.run.traceId);
  assert.ok(root.querySelector("#confirm").disabled);
  choose("#before",fixture.run.traceId);
  assert.equal(root.querySelector("[data-verdict]"),null);
  click("#confirm");
  assert.ok(root.querySelector("[data-verdict=not_observed]"));
  delete after.run.spans[2].usage;
  await app.refresh();
  assert.equal(root.querySelector("[data-verdict]"),null);
  click("#confirm");
  assert.ok(root.querySelector("[data-verdict=inconclusive]"));
  after.run.status="error";
  await app.refresh();
  click("#confirm");
  assert.ok(root.querySelector("[data-verdict=regression]"));
});

test("optional refresh skips inspection, avoids overlap and preserves the query",async()=>{
  let reads=0,tick,done,closed;
  const {root,click,dom}=await mount(()=>++reads===2?new Promise(resolve=>{done=resolve;}):data());
  dom.window.setInterval=(fn,period)=>{tick=fn;assert.equal(period,15000);return 7;};
  dom.window.clearInterval=id=>{closed=id;};
  assert.equal(root.querySelector("#auto").getAttribute("aria-pressed"),"false");
  click("#auto");
  await tick(); // jsdom has a hidden document
  assert.equal(reads,1);
  Object.defineProperty(dom.window.document,"hidden",{value:false});
  const pending=tick();
  await tick();
  assert.equal(reads,2);
  click(".column");
  done(data([]));
  await pending;
  await tick();
  assert.equal(reads,2);
  assert.ok(root.querySelector("#back"));
  click("[data-page=compare]");
  await tick();
  assert.equal(reads,2);
  click("[data-page=runs]");
  const q=root.querySelector("#query");
  q.value="lookup";
  q.dispatchEvent(new dom.window.Event("input",{bubbles:true}));
  await tick();
  assert.equal(reads,2);
  root.querySelector("#query").blur();
  await tick();
  assert.equal(reads,3);
  assert.equal(root.querySelector("#query").value,"lookup");
  click("#auto");
  assert.equal(closed,7);
});

test("cache bypass and fields sampled only in partial runs never imply zero waste or savings",async()=>{
  const old=structuredClone(fixture),next=structuredClone(fixture);
  delete old.flow.sources[0].fields;
  next.run.traceId="c".repeat(32);
  next.run.spans.push({...next.run.spans[2],id:"d".repeat(16),usage:{input:0,output:0}});
  next.flow.localHits=1;
  const {root,click,dom}=await mount(()=>({...data([old,next]),rates}));
  click("[data-page=context]");
  assert.match(root.textContent,/1 \/ 2/);
  assert.equal(root.querySelector("tbody tr td:last-child").textContent,"—");
  click("[data-page=compare]");
  for (const [id,item] of [["before",old],["after",next]]) {
    const el=root.querySelector("#"+id);
    el.value=item.run.traceId;
    el.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  }
  click("#confirm");
  assert.ok(root.querySelector("[data-verdict=inconclusive]"));
  assert.equal(root.querySelectorAll(".tool-delta").length,0);
  for (const el of root.querySelectorAll("tbody td:last-child")) assert.equal(el.textContent,"—");
});

test("context capacity limits leave the time filter and cost analysis usable",async()=>{
  const rows=Array.from({length:4097},(_,i)=>{
    const r=structuredClone(fixture);
    r.run.traceId=(i+1).toString(16).padStart(32,"0");
    r.run.spans[1].name=r.flow.sources[0].name="lookup"+i;
    return r;
  });
  const {root,click}=await mount(()=>data(rows));
  assert.match(root.textContent,/范围过大/);
  assert.ok(root.querySelector(".range"));
  click("[data-page=cost]");
  assert.match(root.textContent,/8,194|8194/);
});

test("application-side time windows recover from a large initial query and never relabel stale data",async()=>{
  const time=fixture.run.startedAt+1;
  const snapshot=(window,hours,rows)=>({...data(rows),source:{window,from:time-hours*3600000,until:time}});
  const requested=[];
  const other=structuredClone(fixture);
  other.run.traceId="8".repeat(32);
  other.run.app="second";
  const {root,click,app}=await mount(period=>{
    requested.push(period);
    if(period==="1h") return snapshot("1h",1,[fixture]);
    if(period==="7d") return snapshot("7d",168,[other]);
    if(period==="30d") return snapshot("30d",720,[]);
    throw Object.assign(Error("limit"),{window:"24h"});
  });
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  assert.match(root.querySelector("[role=alert]").textContent,/10,000/);
  click("[data-window='1h']");
  await settle();
  assert.equal(root.querySelectorAll(".column").length,1);
  await app.refresh();
  click("[data-window='24h']");
  await settle();
  assert.equal(root.querySelector("[data-window='1h']").getAttribute("aria-pressed"),"true");
  assert.match(root.textContent,/上次读取/);
  click("[data-window='7d']");
  await settle();
  assert.match(root.textContent,/没有运行/);
  assert.equal(root.querySelector("#scope").value,"demo · test · 诊断");
  click("[data-window='30d']");
  await settle();
  assert.ok(root.querySelector("[data-window='1h']"));
  assert.deepEqual(requested,[undefined,"1h","1h","24h","7d","30d"]);
  await assert.rejects(loadLocal("a".repeat(64),"all"),/source/);
});

test("application history counts a run once across half-open buckets and prices its calls",async()=>{
  const hour=3600000,from=fixture.run.startedAt;
  const rows=[0,1,hour-1,hour,24*hour].map((delta,i)=>{
    const item=structuredClone(fixture);
    item.run.startedAt+=delta;
    item.run.traceId=(i+1).toString().repeat(32);
    return item;
  });
  const range={from,until:from+24*hour};
  const {periods}=buckets(rows,range,rates);
  assert.equal(periods.length,24);
  assert.equal(periods[0].metrics.runs,3);
  assert.equal(periods[0].metrics.modelCalls,6);
  assert.equal(periods[0].metrics.costUsd,0.001464);
  assert.equal(periods[1].metrics.runs,1);
  assert.equal(periods[2].metrics,null);
  assert.equal(periods.reduce((n,r)=>n+(r.metrics?.runs||0),0),4);
  const {click,root}=await mount(()=>({...data(rows.slice(0,4)),rates,source:{...range,window:"24h"}}));
  click("[data-page=cost]");
  click("[data-dimension=time]");
  assert.equal(root.querySelectorAll(".history tbody tr").length,24);
  assert.match(root.querySelector(".history").textContent,/\$0\.001464/);
});
