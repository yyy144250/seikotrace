// Exercise the shipped views with logs from an isolated, installed LangChain service.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {start} from "../dist/web/app.js";

const read=name=>readFileSync("artifacts/optimization/"+name,"utf8");
const raw=read("cases.json"), cases=JSON.parse(raw);
const rates=JSON.parse(read("rates.json"));
const records=read("runs.jsonl").trimEnd().split("\n").map(line=>JSON.parse(line));
const {window}=new JSDOM(readFileSync("dist/web/index.html","utf8"));
const root=window.document.getElementById("root");
const find=sel=>root.querySelector(sel);
const click=sel=>find(sel).click();
const select=(sel,value,event="change")=>{
  const field=find(sel);
  field.value=value;
  field.dispatchEvent(new window.Event(event,{bubbles:true}));
};
const utc=id=>new Date(records.find(r=>r.run.traceId===id).run.startedAt)
  .toISOString().replace("T"," ").slice(0,-1);

try {
  const app=start(root,()=>({version:1,demo:true,rates,records}));
  await app.ready;
  click("[data-page=cost]");
  click("[data-dimension=split]");
  select("[data-split=cut]",utc(cases[0].baseline),"input");
  select("[data-split=until]",utc(cases.find(c=>c.clipped).clipped),"input");
  click("#diagnose");
  assert.match(find(".recommend").textContent,/read_bundle.*modules/s);
  assert.match(find(".drivers").textContent,/0\.21187/);
  assert.match(find(".lenses").textContent,/model_request/);

  click("[data-page=compare]");
  click("[data-mode=multiple]");
  const input=find("#case-file");
  Object.defineProperty(input,"files",{value:[{size:raw.length,arrayBuffer:async()=>new TextEncoder().encode(raw)}]});
  input.dispatchEvent(new window.Event("change",{bubbles:true}));
  await new Promise(setImmediate);
  assert.equal(root.querySelectorAll(".case-row").length,10);
  assert.equal(find("#verification"),null);
  click('[data-goal="context"]');
  click("#verify");
  assert.equal(find("#verification").dataset.verdict,"observed");
  assert.match(find(".verification").textContent,/0\.22696.*0\.01509/s);

  click("[data-mode=single]");
  const clipped=cases.find(c=>c.clipped);
  select("#before",clipped.baseline);
  select("#after",clipped.clipped);
  click("#confirm");
  assert.equal(find(".result").dataset.verdict,"regression");
  console.log("Workbench · recurring field, 10 imported pairs and one clipped regression verified");
} finally {
  window.close();
}
