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
