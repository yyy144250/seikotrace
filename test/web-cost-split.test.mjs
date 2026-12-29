import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {start} from "../dist/web/app.js";
import {diagnoseCost} from "../dist/web/engine.js";
import {diagnosisPanel} from "../dist/web/diagnosis.js";

const fixture=JSON.parse(readFileSync("contracts/context-v1.json"));
const rates=[{provider:"demo",model:"mini",input:2,cached:1,output:4}];
const at=fixture.run.startedAt;
const utc=offset=>new Date(at+offset).toISOString().slice(0,-1).replace("T"," ");
function batch() {
  return Array.from({length:21},(_,i)=>{
    const row=structuredClone(fixture);
    row.run.traceId=(i+1).toString(16).padStart(32,"0");
    row.run.startedAt+=i;
    if (i<10) row.run.spans[3].usage.input=60;
    if (i===20) row.run.status="error";
    return row;
  });
}
const snapshot=records=>({version:1,demo:true,rates,records});
async function mount(t,read) {
  const {window}=new JSDOM('<div id="root"></div>');
  t.after(()=>window.close());
  const root=window.document.querySelector("#root");
  const app=start(root,read);
  await app.ready;
  const find=s=>root.querySelector(s);
  const click=s=>find(s).click();
  function edit(key,value) {
    const field=find(`[data-split=${key}]`);
    field.value=value;
    field.dispatchEvent(new window.Event("input",{bubbles:true}));
  }
  function open() {
    click("nav [data-page=cost]");
    click("[data-dimension=split]");
  }
  return {app,find,click,edit,open};
}

test("explicit UTC millisecond cut includes ties on the right and allows an exclusive end",async t=>{
  const records=batch();
  records[11].run.startedAt=at+10;
  const {find,click,edit,open,app}=await mount(t,()=>snapshot(records.toReversed()));
  open();
  assert.equal(find("[data-split=from]").value,utc(0));
  assert.equal(find("[data-split=cut]").value,utc(10));
  assert.equal(find("[data-split=until]").value,utc(21));
  assert.match(find("#split-preview").textContent,/前段 10 次 · 后段 11 次/);
  assert.equal(find("#split-result"),null);
  edit("until",utc(20));
  assert.match(find("#split-preview").textContent,/前段 10 次 · 后段 10 次 · 未纳入 1 次/);
  click("#diagnose");
  const result=find("#split-result");
  assert.ok(result.querySelector('[aria-label="费用归因"]'));
  const expected=result.ownerDocument.createElement("div");
  expected.innerHTML=diagnosisPanel(diagnoseCost(records.slice(0,10),records.slice(10,20),rates));
  assert.equal(result.innerHTML,expected.innerHTML);
  edit("cut",utc(11));
  assert.equal(find("#split-result"),null);
  assert.match(find("#split-preview").textContent,/前段 12 次 · 后段 8 次.*至少需要 10 次/s);
  edit("from",utc(1));
  assert.match(find("#split-preview").textContent,/前段 11 次 · 后段 8 次/);
  click("#diagnose");
  await app.refresh();
  assert.equal(find("#split-result"),null);
  assert.equal(find("[data-split=until]").value,utc(21));
});

test("malformed dates, empty groups and one shared start time block analysis",async t=>{
  const records=batch();
  const {find,open,edit,app}=await mount(t,()=>snapshot(records));
  open();
  for (const value of ["", "2024-02-31 00:00:00.001",utc(0),utc(21),utc(22)]) {
    edit("cut",value);
    assert.ok(find("#diagnose").disabled);
  }
  edit("cut",utc(10));
  assert.equal(find("#diagnose").disabled,false);
  edit("from",utc(-2));
  edit("cut",utc(-1));
  assert.match(find(".split-error").textContent,/两段都需要/);
  for (const r of records) r.run.startedAt=at;
  await app.refresh();
  assert.match(find(".split-error").textContent,/只有一个开始时间/);
  assert.ok(find("#diagnose").disabled);
});

test("application windows partition only the active scope, without reading extra data",async t=>{
  const records=batch(),other=batch()[0];
  Object.assign(other.run,{traceId:"f".repeat(32),app:"other"});
  let reads=0;
  const {find,open,click}=await mount(t,()=>{
    reads++;
    return {...snapshot([...records,other]),source:{window:"1h",from:at,until:at+3600000}};
  });
  open();
  assert.match(find("#split-preview").textContent,/前段 10 次 · 后段 11 次 · 未纳入 0 次/);
  click("#diagnose");
  assert.ok(find("#split-result"));
  assert.equal(reads,1);
});

test("a fixed detail interval can analyze its own records and return to the original summary",async t=>{
  const step=3600000,from=Math.floor(at/step)*step,until=from+step;
  const bucket={from,until,runs:21,ok:20,error:1,canceled:0,unknown:0,modelCalls:42,
    metered:42,input:4020,output:462,cached:840,cacheReports:42,priced:42,costUsd:0.009048,dropped:0};
  const scope={app:"demo",environment:"test",name:"诊断"};
  const summary={version:2,demo:true,scope,buckets:[bucket],source:{window:"24h",from,until:from+24*step}};
  const calls=[];
  const {find,open,click}=await mount(t,query=>{
    calls.push(query);
    return query?{...snapshot(batch()),source:{window:"detail",...query}}:summary;
  });
  assert.equal(find("[data-dimension=split]"),null);
  click("#period-0");
  await new Promise(resolve=>setImmediate(resolve));
  open();
  click("#diagnose");
  assert.ok(find("#split-result"));
  click("main [data-page=trends]");
  assert.equal(find("#split-result"),null);
  assert.ok(find("#period-0"));
  assert.deepEqual(calls,[undefined,{from,until}]);
});

test("code.json annotates the exact tool, field and step only for the confirmed later runs",async t=>{
  const records=batch().slice(0,20);
  for (const r of records.slice(10)) {
    r.run.spans[0].name="lookup"; // Identical labels must not imply identical locations.
    r.run.spans[1].outputBytes=1000;
    Object.assign(r.flow.sources[0],{bytes:1000,preparedBytes:2000,sentBytes:3000,fields:[{name:"rows",bytes:900}]});
  }
  const tool={kind:"tool",name:"lookup",file:"src/query.ts",line:4,symbol:"read"};
  const map={version:1,app:"demo",environment:"test",name:"诊断",revision:"workspace",
    traceIds:records.slice(10).map(r=>r.run.traceId),
    entries:[tool,{...tool,kind:"field",field:"rows",line:7,symbol:"emit"},{...tool,kind:"step",line:3,symbol:"check"}]};
  const {find,click,open,edit}=await mount(t,()=>snapshot(records));
  open();
  assert.equal(find("#code-file"),null);
  click("#diagnose");
  const send=async text=>{
    const el=find("#code-file");
    const raw=new TextEncoder().encode(text);
    Object.defineProperty(el,"files",{value:[{size:raw.length,arrayBuffer:async()=>raw}]});
    el.dispatchEvent(new el.ownerDocument.defaultView.Event("change",{bubbles:true}));
    await new Promise(setImmediate);
  };
  const valid=JSON.stringify(map);
  await send(valid);
  const result=find("#locations");
  assert.equal(result.ownerDocument.activeElement,result);
  assert.match(result.textContent,/workspace/);
  assert.doesNotMatch(result.textContent,/[a-f0-9]{32}/);
  assert.match(find(".tool-lead [data-kind=tool]").textContent,/query.ts:4 · read/);
  assert.match(find(".tool-lead [data-kind=field]").textContent,/query.ts:7 · emit/);
  assert.match(find(".charge [data-kind=step]").textContent,/query.ts:3 · check/);
  map.entries[1].field="other";
  await send(JSON.stringify(map));
  assert.match(find(".tool-lead [data-kind=field]").textContent,/缺少映射/);
  assert.doesNotMatch(find("#locations").textContent,/emit/);
  for (const text of [valid.replace('{"version"', '{"version":1,"version"'),valid.replace(map.traceIds[0],records[0].run.traceId)]) {
    await send(text);
    assert.equal(find("#locations"),null);
    assert.equal(find(".code-point"),null);
    assert.match(find("#code-hint").textContent,/导入失败/);
  }
  await send(valid);
  const pending=send(valid);
  edit("cut",utc(11));
  await pending;
  assert.equal(find("#code-panel"),null);
  click("#diagnose");
  assert.equal(find("#locations"),null);
});
