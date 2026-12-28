import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {start, loadLocal} from "../dist/web/app.js";
import {html} from "../dist/web/ui.js";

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
