// Exercise the shipped views with logs from an isolated, installed LangChain service.
import assert from "node:assert/strict";
import {readFileSync, writeFileSync} from "node:fs";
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

  await upload(root,"code-file","code");
  const field=JSON.parse(read("code.json")).entries.find(e=>e.kind==="field");
  assert.ok(find('.tool-lead .code-point[data-kind="field"]').textContent.includes(field.file+":"+field.line));
  const diagnosis=find("#split-result").outerHTML;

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

  const success=find("#verification").outerHTML;
  click(".case-editor summary");
  click("[data-mode=single]");
  const clipped=cases.find(c=>c.clipped);
  select("#before",clipped.baseline);
  select("#after",clipped.clipped);
  click("#confirm");
  assert.equal(find(".result").dataset.verdict,"regression");
  writeExample(diagnosis,success,find(".result").outerHTML,await verifyGates());
  await verifyReplay();
  console.log("Workbench · recurring field, 10 imported pairs and one clipped regression verified");
} finally {
  window.close();
}

// Export only the deterministic demo. Keep the intentionally broken variant in
// the complete journal and the standalone report, outside the two time periods.
function writeExample(diagnosis,success,regression,gates) {
  const save=(name,body)=>writeFileSync("artifacts/optimization/"+name,body,{mode:0o600});
  const paired=cases.map(({caseId,baseline,optimized})=>({caseId,baseline,optimized}));
  const ids=new Set(paired.flatMap(c=>[c.baseline,c.optimized]));
  const sample=records.filter(r=>ids.has(r.run.traceId));
  assert.equal(sample.length,20);
  assert.ok(sample[9].run.startedAt<sample[10].run.startedAt);
  assert.equal(read("paired.jsonl"),sample.map(r=>JSON.stringify(r)+"\n").join(""));
  assert.equal(read("pairs.json"),JSON.stringify(paired,null,2)+"\n");

  // No live controls, external resources, credentials or run identifiers.
  const report=`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>SeikoTrace · 构建体积诊断助手的优化实验</title>
    <style>${readFileSync("dist/web/styles.css","utf8")}
      .wrap {max-width:1000px} .brand {color:var(--brand)}
      .story {margin-top:10px;max-width:65em} .diagnosis {margin-top:0}
      [data-gate]{padding:16px;margin-top:16px;border-radius:10px;background:var(--mint)}
      [data-gate="fail"]{background:#fff2ed} [data-rule]{color:var(--bad)}
      @media print { section {break-inside:avoid} }
    </style></head><body>
    <header><div class="wrap toolbar"><b class="brand">SeikoTrace</b>
      <span class="demo">本地模拟计量</span></div></header>
    <main class="wrap"><div><h1>把构建清单改成按需查询，值得吗？</h1>
      <p class="story">独立 LangChain 服务运行了两类任务，每类重复五次。模型回复、Token 和价格均为模拟值，只说明这次实验的结果。</p>
    </div>
    <section class="panel"><h2>01　为什么变贵了</h2>
      <p class="story">先运行精简版，再切回发送整份清单的版本，模拟费用上涨。两段的业务量相同，重点看每次运行重复带入了什么。</p>
      ${diagnosis}</section>
    <div><h2>02　按需补查能保住结果吗？</h2>
      <p class="story">这里按改动方向看同一批数据。调整前发送整份清单，调整后只在追溯间接依赖时补查。虽然多调用了五次模型，输入量却大幅减少。</p></div>
    ${success}
    <div><h2>03　如果连补查也去掉呢？</h2>
      <p class="story">再跑一次间接依赖案例，复用同一案例的原始基线。费用更低，但助手找不到是谁引入了依赖，业务检查失败。这条额外对照没有混进前面的十对样本。</p></div>
    ${regression}
    <section class="panel"><h2>04　CI 会拦住哪些改动？</h2>
      <p class="story">下面依次检查按需补查、切回完整清单和过度裁剪。前两项使用同一批十对运行，最后一项只检查一个间接依赖案例。</p>
      ${gates}</section></main></body></html>`;
  const doc=new JSDOM(report).window;
  assert.equal(doc.document.querySelector("button,input,script,link,select,[src]"),null);
  assert.equal(doc.document.querySelectorAll("[data-verdict]").length,2);
  assert.ok(records.every(r=>!report.includes(r.run.traceId)));
  assert.equal(doc.document.querySelectorAll("[data-gate]").length,3);
  doc.close();
  save("report.html",report);
}

async function verifyReplay() {
  const demo=read("paired.jsonl").trimEnd().split("\n").map(line=>JSON.parse(line));
  const pairs=read("pairs.json");
  const replay=root.cloneNode(false);
  const view=start(replay,()=>({version:1,demo:true,rates,records:demo}));
  await view.ready;
  replay.querySelector('[data-page="cost"]').click();
  replay.querySelector('[data-dimension="split"]').click();
  replay.querySelector("#diagnose").click();
  assert.match(replay.querySelector(".recommend").textContent,/read_bundle.*modules/s);
  const {pairCases}=await import("../dist/web/engine.js");
  assert.equal(pairCases(demo,pairs).before.length,10);
}

// Exercise the actual local File input handlers, including re-importing a different policy.
async function upload(host,id,...names) {
  const el=host.querySelector("#"+id);
  const files=names.map(name=>{
    const bytes=new TextEncoder().encode(read(name+".json"));
    return {size:bytes.length,arrayBuffer:async()=>bytes.buffer};
  });
  Object.defineProperty(el,"files",{configurable:true,value:files});
  el.dispatchEvent(new window.Event("change",{bubbles:true}));
  await new Promise(setImmediate);
}

async function verifyGates() {
  const fragments=[];
  for(const [name,pairs,policy] of [
    ["approved","pairs","policy"],["overrun","reverse","policy"],["quality","cases","single-policy"]
  ]) {
    const host=root.cloneNode(false);
    const view=start(host,()=>({version:1,demo:true,rates,records}));
    await view.ready;
    host.querySelector("[data-page=compare]").click();
    host.querySelector("[data-mode=multiple]").click();
    if(name==="quality") {
      const field=host.querySelector("#candidate");
      field.value="clipped";
      field.dispatchEvent(new window.Event("change",{bubbles:true}));
    }
    if (name==="overrun") {
      await upload(host,"case-file",policy,pairs,"code");
      assert.equal(host.querySelector("#gate"),null);
      assert.match(host.querySelector("#pending-checks").textContent,/CI 策略.*代码清单/);
      host.querySelector("#verify").click();
    } else {
      await upload(host,"case-file",pairs);
      host.querySelector("#verify").click();
      await upload(host,"code-file","code");
      await upload(host,"policy-file",policy);
    }
    const gate=host.querySelector("#gate");
    const report=JSON.parse(read("check-"+name+".json"));
    assert.equal(gate.dataset.gate,report.status);
    assert.deepEqual([...gate.querySelectorAll("[data-rule]")].map(el=>el.dataset.rule),report.violations.map(v=>v.rule));
    assert.match(host.querySelector("#locations").textContent,/src\/bundle\.ts:\d+/);
    const panel=gate.cloneNode(true);
    panel.removeAttribute("id");
    panel.removeAttribute("tabindex");
    fragments.push(panel.outerHTML);
    if(name==="approved") {
      await upload(host,"policy-file","single-policy");
      assert.equal(host.querySelector("#gate").dataset.gate,"inconclusive");
    }
  }
  return fragments.join("");
}
