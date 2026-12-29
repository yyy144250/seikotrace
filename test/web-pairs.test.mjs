import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {start} from "../dist/web/app.js";

const fixture=JSON.parse(readFileSync("contracts/context-v1.json"));
const rates=[{provider:"demo",model:"mini",input:2,cached:1,output:4}];

// All records share a timestamp and operation. Only the user knows which go together.
function record(id,optimized=false) {
  const r=structuredClone(fixture);
  r.run.traceId=id.repeat(32);
  if (optimized) {
    r.run.spans[3].usage.input=60;
    r.flow.events[3].toolIds.pop();
    Object.assign(r.flow.sources[0],{sentCopies:2,sentBytes:36});
  }
  return r;
}
async function mount(t) {
  const records=[record("d"),record("b",true),record("a"),record("c",true)];
  const data={version:1,demo:true,records,rates};
  const dom=new JSDOM('<div id="root"></div>');
  t.after(()=>dom.window.close());
  const root=dom.window.document.querySelector("#root");
  const app=start(root,()=>data);
  await app.ready;
  const get=s=>root.querySelector(s);
  const click=s=>get(s).click();
  function choose(selector,value) {
    const el=get(selector);
    el.value=value;
    assert.equal(el.value,value);
    el.dispatchEvent(new dom.window.Event("change",{bubbles:true}));
  }
  function pair(a,b) {
    choose("#before",records[a].run.traceId);
    choose("#after",records[b].run.traceId);
    assert.equal(get("#add-pair").disabled,false);
    click("#add-pair");
  }
  click("[data-page=compare]");
  click("[data-mode=multiple]");
  return {root,get,click,choose,pair,records,app,data};
}

test("multiple cases require independent manual pairs, with draft, detail and removal safeguards",async t=>{
  const {get,click,choose,pair,records}=await mount(t);
  const id=records[0].run.traceId;
  assert.equal(get("#before").value,"");
  assert.equal(get("#after").value,"");
  choose("#before",id);
  choose("#after",id);
  assert.ok(get("#add-pair").disabled);
  pair(0,3);
  assert.ok(get("#verify").disabled);
  assert.equal(get("#before").value,"");
  assert.ok(get(`#after option[value="${id}"]`).disabled);
  click(".case-row [data-run]");
  click("[data-side=after]");
  choose("#before",records[2].run.traceId);
  assert.ok(get("#add-pair").disabled);
  assert.match(get(".actions").textContent,/已加入其他配对/);
  click("#clear-pair");
  pair(2,1);
  assert.equal(get("[data-verdict]"),null);
  click("#verify");
  const result=get("#verification");
  assert.equal(result.dataset.verdict,"observed");
  assert.equal(get(".case-editor").open,false);
  assert.ok(result.compareDocumentPosition(get(".case-row")) & 4);
  assert.match(get(".verify-lead").textContent,/业务成功.*2 \/ 2 → 2 \/ 2/s);
  assert.match(result.textContent,/\$0\.000976\s*\$0\.000736\s*−\$0\.00024/);
  assert.match(result.textContent,/每次成功成本\s*\$0\.000488\s*\$0\.000368\s*−\$0\.00012/);
  assert.match(result.textContent,/−24\.59%/);
  assert.match(get(".tool-delta").textContent,/lookup.*重复 −36 B · 发送 −36 B/);
  click(".case-row [data-run]");
  click("#back");
  assert.ok(get("#verification"));
  click("[data-remove-pair='0']");
  assert.equal(get("#verification"),null);
  assert.equal(get(".case-row [data-run]").dataset.run,records[2].run.traceId);
  assert.ok(get("#verify").disabled);
  assert.equal(get(`#after option[value="${id}"]`).disabled,false);
});

test("one regression is visible even when the total falls and the engine sorts by ID",async t=>{
  const {get,click,pair,records,app}=await mount(t);
  records[3].run.status="error";
  await app.refresh();
  pair(0,3);
  pair(2,1);
  click("#verify");
  assert.ok(get("[data-verdict=regression]"));
  assert.match(get(".notice").textContent,/原本成功/);
  assert.match(get(".case-result").textContent,/失败.*业务退化/);
  assert.match(get(".case-result").textContent,/−\$0\.00012/);
});

test("changing the goal requires reverification and missing evidence is never shown as zero",async t=>{
  const {get,click,pair,records,app,data}=await mount(t);
  delete records[3].flow.transport;
  await app.refresh();
  pair(0,3);
  pair(2,1);
  click("#verify");
  assert.ok(get("[data-verdict=observed]"));
  click("[data-goal=context]");
  assert.equal(get("#verification"),null);
  click("#verify");
  assert.ok(get("[data-verdict=inconclusive]"));
  assert.match(get(".notice").textContent,/出站记录不完整/);
  assert.equal(get(".tool-delta"),null);
  data.rates=[];
  await app.refresh();
  assert.equal(get(".case-row"),null);
  assert.equal(get("#verification"),null);
  pair(0,3);
  pair(2,1);
  click("#verify");
  assert.match(get(".notice").textContent,/计价不全/);
  assert.doesNotMatch(get("#verification").textContent,/\$/);
});

test("refresh, scope and time changes invalidate manual pairs without dropping expired cases silently",async t=>{
  let now=fixture.run.startedAt+10;
  t.mock.method(Date,"now",()=>now);
  const {get,click,pair,choose,records,app}=await mount(t);
  records[0].run.startedAt=now-86400000;
  const extra=record("e");
  extra.run.app="second";
  records.push(extra);
  await app.refresh();
  click("[data-days='1']");
  pair(0,3);
  pair(2,1);
  click("#verify");
  assert.ok(get("#verification"));
  now++;
  click("[data-page=compare]");
  assert.equal(get("#verification"),null);
  assert.ok(get("#verify").disabled);
  assert.match(get(".notice").textContent,/已超出范围/);
  click("[data-days='0']");
  assert.equal(get(".case-row"),null);
  pair(2,1);
  const scope=get("#scope").value;
  choose("#scope",get("#scope").options[1].value);
  choose("#scope",scope);
  click("[data-mode=multiple]");
  assert.equal(get(".case-row"),null);
  pair(0,3);
  records[0]=record("d",true);
  await app.refresh();
  assert.equal(get(".case-row"),null);
});


test("an unfinished pair cannot silently enter or be omitted from the verification",async t=>{
  const {get,click,pair,choose,records,app}=await mount(t);
  records.push(record("e"),record("f"));
  await app.refresh();
  pair(0,3);
  pair(2,1);
  click("#verify");
  assert.ok(get("#verification"));
  choose("#before",records[4].run.traceId);
  assert.equal(get("#verification"),null);
  assert.ok(get("#verify").disabled);
  choose("#after",records[5].run.traceId);
  assert.ok(get("#verify").disabled);
  click("[data-mode=single]");
  assert.equal(get("#verify"),null);
  assert.equal(get("[data-verdict]"),null);
  click("#confirm");
  assert.ok(get("[data-verdict=not_observed]"));
  click("[data-mode=multiple]");
  assert.equal(get("[data-verdict]"),null);
  click("#clear-pair");
  click("#verify");
  assert.ok(get("[data-verdict=observed]"));
});

test("import an explicit local manifest, confirm separately and discard stale reads",async t=>{
  const {get,click,records,root}=await mount(t);
  const data=JSON.stringify([{caseId:"indirect",baseline:records[0].run.traceId,optimized:records[1].run.traceId},
    {caseId:"direct",baseline:records[2].run.traceId,optimized:records[3].run.traceId}]);
  const send=(arrayBuffer,size=data.length)=>{
    const el=get("#case-file");
    Object.defineProperty(el,"files",{value:[{arrayBuffer,size}],configurable:true});
    el.dispatchEvent(new root.ownerDocument.defaultView.Event("change",{bubbles:true}));
  };
  const load=async()=>new TextEncoder().encode(data);
  send(load,1048577);
  assert.match(get("#manifest-hint").textContent,/导入失败/);
  send(async()=>new TextEncoder().encode(data.replace("indirect","direct")));
  await new Promise(setImmediate);
  assert.equal(get(".case-row"),null);
  assert.match(get("#manifest-hint").textContent,/导入失败/);
  send(load);
  click("[data-mode=single]");
  await new Promise(setImmediate);
  click("[data-mode=multiple]");
  assert.equal(get(".case-row"),null);
  send(load);
  await new Promise(setImmediate);
  assert.equal(get(".case-row b").textContent,"indirect");
  assert.equal(get("#verification"),null);
  click("#verify");
  assert.equal(get("#verification").dataset.verdict,"observed");
  click("#clear-pairs");
  assert.equal(get(".case-row"),null);
  assert.ok(get("#case-file"));
});
