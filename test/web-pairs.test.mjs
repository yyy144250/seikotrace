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

function send(get,selector,value) {
  const file=get(selector);
  const bytes=new TextEncoder().encode(typeof value==="string"?value:JSON.stringify(value));
  Object.defineProperty(file,"files",{value:[{size:bytes.length,arrayBuffer:async()=>bytes}]});
  file.dispatchEvent(new file.ownerDocument.defaultView.Event("change",{bubbles:true}));
  return new Promise(setImmediate);
}

const policy={version:1,minPairs:2,maxCostBps:0,maxCaseCostBps:0,maxInputBps:0,maxReviewBps:0};

test("manual case IDs drive the gate, and replacing or editing evidence withdraws old results",async t=>{
  const {get,click,pair,records}=await mount(t);
  pair(0,3);
  pair(2,1);
  assert.equal(get("#policy-file"),null);
  assert.equal(get("#code-file"),null);
  click("#verify");
  const p={...policy,caseIds:["case-2","case-1"]};
  await send(get,"#policy-file",p);
  assert.equal(get("#gate").dataset.gate,"pass");
  assert.equal(get("#gate").ownerDocument.activeElement,get("#gate"));
  assert.match(get("#gate").textContent,/重复待查量 ≤ 0%/);
  const code={version:1,app:"demo",environment:"test",name:"诊断",revision:"workspace",
    traceIds:[records[3].run.traceId,records[1].run.traceId],
    entries:[{kind:"tool",name:"lookup",file:"src/tools.ts",line:27,symbol:"lookup"}]};
  await send(get,"#code-file",code);
  assert.match(get(".tool-delta").textContent,/tools.ts:27/);
  assert.ok(get("#locations"));
  assert.ok(get("#gate[data-gate=pass]"));
  await send(get,"#code-file",{...code,traceIds:[records[0].run.traceId,records[2].run.traceId]});
  assert.equal(get("#locations"),null);
  assert.match(get("#code-hint").textContent,/导入失败/);
  const bad=send(get,"#policy-file",'{"minPairs":2,'+JSON.stringify(p).slice(1));
  assert.equal(get("#gate"),null);
  await bad;
  assert.match(get("#policy-hint").textContent,/导入失败/);
  await send(get,"#policy-file",{...policy,minPairs:3,caseIds:["missing"]});
  assert.equal(get("#gate").dataset.gate,"inconclusive");
  assert.ok(get("#gate [data-blocker=min_pairs]"));
  assert.ok(get("#gate [data-blocker=case_set]"));
  await send(get,"#code-file",code);
  const pending=send(get,"#policy-file",p);
  click("[data-goal=context]");
  click("#verify");
  await pending;
  assert.equal(get("#gate"),null);
  assert.equal(get("#locations"),null);
  await send(get,"#policy-file",p);
  click("[data-remove-pair='0']");
  assert.equal(get("#gate"),null);
  assert.equal(get(".case-row b").textContent,"case-2");
});

test("both manifest candidates require all 21 referenced runs and retain the business label on failure",async t=>{
  const {get,click,choose,records,app,root}=await mount(t);
  const rows=Array.from({length:21},(_,i)=>{
    const row=record("a",i>=10);
    row.run.traceId=(i+1).toString(16).padStart(32,"0");
    return row;
  });
  rows[20].run.status="error";
  const cases=rows.slice(0,10).map((r,i)=>({caseId:"order-"+i,baseline:r.run.traceId,optimized:rows[i+10].run.traceId}));
  cases[7].clipped=rows[20].run.traceId;
  records.splice(0,records.length,...rows.slice(0,20));
  await app.refresh();
  assert.equal(get("#candidate").value,"optimized");
  await send(get,"#case-file",cases);
  assert.match(get("#manifest-hint").textContent,/导入失败/);
  records.push(rows[20]);
  await app.refresh();
  const pending=send(get,"#case-file",cases);
  choose("#candidate","clipped");
  await pending;
  assert.equal(get(".case-row"),null);
  await send(get,"#case-file",cases);
  assert.equal(root.querySelectorAll(".case-row").length,1);
  assert.equal(get(".case-row b").textContent,"order-7");
  click("#verify");
  const p={...policy,caseIds:cases.map(c=>c.caseId)};
  await send(get,"#policy-file",p);
  assert.ok(get("#gate[data-gate=fail]"));
  assert.match(get("#gate [data-rule=business]").textContent,/业务退化.*order-7/);
  assert.ok(get("#gate [data-blocker=min_pairs]"));
  click("#clear-pairs");
  choose("#candidate","optimized");
  await send(get,"#case-file",cases);
  assert.equal(root.querySelectorAll(".case-row").length,10);
  click("#verify");
  assert.equal(get("#gate"),null);
  await send(get,"#policy-file",p);
  assert.ok(get("#gate[data-gate=pass]"));
});

test("a cost violation shows the imported business ID even if the total cost goes down",async t=>{
  const {get,click,records,app}=await mount(t);
  records[3].run.spans[3].usage.input=130;
  await app.refresh();
  const id=i=>records[i].run.traceId;
  await send(get,"#case-file",[{caseId:"winter",baseline:id(0),optimized:id(3)},
    {caseId:"autumn",baseline:id(2),optimized:id(1)}]);
  click("#verify");
  assert.ok(get("#verification[data-verdict=observed]"));
  await send(get,"#policy-file",policy);
  assert.equal(get("#gate").dataset.gate,"fail");
  assert.match(get("#gate [data-rule=case_cost]").textContent,/单案例费用超限.*winter/);
  assert.doesNotMatch(get("#gate").textContent,/[a-f0-9]{32}/);
});

test("lead with the largest tool change and group repeated rule hits while keeping each business ID",async t=>{
  const {root,get,click,pair,records,app}=await mount(t);
  const doc=root.ownerDocument;
  doc.defaultView.location.hash="local-token";
  const row=records[0];
  Object.assign(row.run.spans[1],{name:"wide",outputBytes:3000});
  Object.assign(row.flow.sources[0],{name:"wide",bytes:3000,sentBytes:9000,preparedBytes:6000});
  await app.refresh();
  pair(1,0);
  pair(3,2);
  click("#verify");
  assert.match(get(".tool-delta").textContent,/wide/);
  assert.match(get("#verification h2").textContent,/总费用上升/);
  assert.match(get("#gate-summary").textContent,/CI 未检查/);
  let picked=false;
  get("#policy-file").addEventListener("click",()=>{picked=true;});
  click("#gate-jump");
  assert.equal(picked,true);
  await send(get,"#policy-file",policy);
  const summary=get("#gate-summary");
  assert.ok(summary.compareDocumentPosition(get("#verification")) & 4);
  assert.match(summary.textContent,/CI 未通过.*总费用超限.*5 项规则/);
  const group=get("#gate .gate-issues details");
  assert.equal(group.open,false);
  assert.match(group.querySelector("summary").textContent,/单案例费用超限 · 2 个案例/);
  assert.deepEqual([...root.querySelectorAll("#gate [data-rule]")].map(e=>e.dataset.rule),
    ["total_cost","success_cost","input","review","case_cost","case_cost"]);
  click("#gate .gate-issues summary");
  assert.ok(group.open);
  assert.match(group.textContent,/case-1.*case-2/s);
  get("#gate-jump").focus();
  click("#gate-jump");
  assert.equal(doc.activeElement,get("#gate"));
  assert.equal(doc.defaultView.location.hash,"#local-token");
  await send(get,"#policy-file",{version:1,minPairs:2,maxCostBps:10000});
  assert.match(get("#gate-summary").textContent,/CI 通过.*已核对 2 对/);
  await send(get,"#policy-file",{...policy,minPairs:3});
  assert.match(get("#gate-summary").textContent,/CI 证据不足.*配对数量不足/);
  await send(get,"#policy-file",{});
  assert.match(get("#gate-summary").textContent,/CI 未检查.*导入失败/);
  click("[data-goal=context]");
  assert.equal(get("#gate-summary"),null);
});

function packet(records) {
  const id=i=>records[i].run.traceId;
  const cases=[{caseId:"west",baseline:id(0),optimized:id(1)},{caseId:"east",baseline:id(2),optimized:id(3)}];
  const code={version:1,app:"demo",environment:"test",name:"诊断",revision:"workspace",traceIds:[id(1),id(3)],
    entries:[{kind:"tool",name:"lookup",file:"src/query.ts",line:21,symbol:"read"}]};
  return {cases,code};
}

function selectFiles(get,...documents) {
  const field=get("#case-file");
  assert.equal(field.multiple,true);
  const files=documents.map(value=>{
    if (value.arrayBuffer) return value;
    const raw=new TextEncoder().encode(typeof value==="string"?value:JSON.stringify(value));
    return {name:"unrelated.json",size:raw.length,arrayBuffer:async()=>raw};
  });
  Object.defineProperty(field,"files",{value:files,configurable:true});
  field.dispatchEvent(new field.ownerDocument.defaultView.Event("change",{bubbles:true}));
  return new Promise(setImmediate);
}

test("choose manifests by shape in any order, showing file types before explicit verification",async t=>{
  const {get,click,records}=await mount(t);
  const {cases,code}=packet(records);
  for (const docs of [[policy,code,cases],[cases,policy],[code,cases],[cases]]) {
    await selectFiles(get,...docs);
    assert.ok(get("#pending-checks").textContent.includes("案例清单"));
    assert.equal(get("#pending-checks").textContent.includes("CI 策略"),docs.includes(policy));
    assert.equal(get("#pending-checks").textContent.includes("代码清单"),docs.includes(code));
    assert.equal(get("#verification,#gate,#locations"),null);
    assert.equal(get("#verify").ownerDocument.activeElement,get("#verify"));
    click("#verify");
    assert.ok(get("#verification"));
    assert.equal(get("#pending-checks"),null);
    assert.equal(!!get("#gate[data-gate=pass]"),docs.includes(policy));
    assert.equal(!!get("#locations"),docs.includes(code));
    click("#clear-pairs");
  }
});

test("reject unexpected file combinations atomically and keep original numeric and duplicate-key tokens",async t=>{
  const {get,click,records}=await mount(t);
  const {cases,code}=packet(records);
  const large={size:1048577,arrayBuffer:()=>assert.fail("oversized file was read")};
  for (const [docs,reason] of [
    [[cases,cases],/重复/],[[cases,code,code],/重复/],[[policy,cases,policy],/重复/],
    [[cases,code,policy,{}],/3 个/],[[code,policy],/案例清单/],[[cases,large],/1 MiB/],
    [[cases,{}],/无法识别/],[[cases,{...code,...policy}],/无法识别/],[[cases,"{"],/JSON/],
    [[JSON.stringify(cases).replace('"caseId"', '"caseId":"west","caseId"'),code],/导入失败/]
  ]) {
    await selectFiles(get,...docs);
    assert.match(get("#manifest-hint").textContent,reason);
    assert.equal(get("#case-file").disabled,false);
    assert.equal(get(".case-row,#pending-checks,#gate,#locations"),null);
  }
  for (const [p,c] of [
    ['{"minPairs":1,'+JSON.stringify(policy).slice(1),JSON.stringify(code).replace('"line":21','"line":21.000000000000000001')],
    [JSON.stringify(policy).replace('"minPairs":2','"minPairs":2.000000000000000001'),'{"version":1,'+JSON.stringify(code).slice(1)]
  ]) {
    await selectFiles(get,cases,p,c);
    assert.ok(get("#pending-checks"));
    click("#verify");
    assert.ok(get("#verification"));
    assert.equal(get("#gate,#locations"),null);
    assert.match(get("#policy-hint").textContent,/导入失败/);
    assert.match(get("#code-hint").textContent,/导入失败/);
    click("#clear-pairs");
  }
});

test("cancelling, changing pairs and refreshing discard pending attachments and late reads",async t=>{
  const {get,click,records,app}=await mount(t);
  const {cases,code}=packet(records);
  const load=()=>selectFiles(get,code,policy,cases);
  await load();
  click("#cancel-checks");
  click("#verify");
  assert.equal(get("#gate,#locations"),null);
  click("#clear-pairs");
  await load();
  click("[data-remove-pair='0']");
  assert.equal(get("#pending-checks"),null);
  click("#verify");
  assert.equal(get("#gate,#locations"),null);
  click("#clear-pairs");
  await load();
  click("#clear-pairs");
  assert.equal(get("#pending-checks,.case-row"),null);
  const pending=load();
  click("[data-mode=single]");
  await pending;
  click("[data-mode=multiple]");
  assert.equal(get("#pending-checks,.case-row"),null);
  await load();
  await app.refresh();
  assert.equal(get("#pending-checks,.case-row"),null);
});
