import {locateCode} from "./engine.js";
import {html,number} from "./ui.js";

const kinds={tool:"工具",field:"字段",step:"步骤"};
const key=({kind,name,field})=>JSON.stringify([kind,name,field]);
const address=row=>row.file?html`<code>${row.file}:${row.line}</code> · <code>${row.symbol}</code>`:html`<span class="unmapped">缺少映射</span>`;

function locations({revision,locations,missing}) {
  const row=r=>html`<div class="location" data-kind="${r.kind}">
    <div>${kinds[r.kind]} <code>${r.name}</code>${r.field?html` / <code>${r.field}</code>`:""}</div>
    <div>${address(r)}</div>${r.runs?html`<small>${number(r.runs)} 次运行</small>`:""}
  </div>`;
  const rows=[...locations,...missing];
  return html`<div id="locations" tabindex="-1">
    <div class="between"><h3>已定位 ${locations.length} 项 · 缺少映射 ${missing.length} 项</h3>
      <small>版本 <code>${revision}</code></small></div>
    ${rows.slice(0,5).map(row)}
    ${rows.length>5?html`<details><summary>其余 ${rows.length-5} 项</summary>${rows.slice(5).map(row)}</details>`:""}
  </div>`;
}

export function codePanel(records,text,scope) {
  let report;
  if (text) {
    try { report=locateCode(records,text); }
    catch { /* Never echo a rejected manifest or silently reuse a prior location. */ }
  }
  const failed=text!==undefined && !report;
  const index=new Map(report?[...report.locations,...report.missing].map(r=>[key(r),r]):[]);
  function point(kind,name,field) {
    const row=index.get(key({kind,name,field}));
    return row?html`<small class="code-point" data-kind="${kind}">${kinds[kind]} · ${address(row)}</small>`:"";
  }
  const panel=html`<section class="panel" id="code-panel">
    <h2>${scope}代码定位</h2>
    <div class="manifest">
      <label class="btn">导入代码清单<input type="file" accept=".json" id="code-file" aria-describedby="code-hint"></label>
      <small id="code-hint" role="status">${failed?"导入失败。请核对清单格式、应用、环境、操作和运行编号，文件上限 1 MiB。":
        "可选 · 在本机读取 code.json，只匹配"+scope+"运行中出现的步骤、工具和字段。不会读取源码。"}</small>
    </div>
    ${report?locations(report):""}
  </section>`;
  return {panel,point};
}
