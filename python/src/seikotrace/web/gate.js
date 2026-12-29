import {checkRegression} from "./engine.js";
import {html} from "./ui.js";

const labels={pass:"通过",fail:"未通过",inconclusive:"证据不足"};
const rules={
  business:"业务退化",case_cost:"单案例费用超限",total_cost:"总费用超限",
  success_cost:"每次成功成本超限",input:"输入 Token 超限",review:"重复待查量超限"
};

function summary(report,groups,issues,invalid) {
  const status=report?.status;
  const first=report?.violations[0];
  const lead=first?rules[first.rule]:issues[report?.blockers[0]];
  const detail=status==="pass"?`已核对 ${report.verification.cases.length} 对案例`:
    status==="fail" && groups.size>1?`${lead}等 ${groups.size} 项规则未通过`:
    first?.caseId?`${lead} · ${groups.get(first.rule).length} 个案例`:
    lead || (invalid?"策略导入失败":"导入策略后可核对预算和业务结果");
  return html`<div class="between" id="gate-summary" data-status="${status || "pending"}">
    <div><b>CI ${labels[status] || "未检查"}</b> ${detail}</div>
    <button class="link" id="gate-jump" aria-controls="${report?"gate":"policy-file"}">${report?"查看规则":"选择策略"}</button>
  </div>`;
}

function violations(rows) {
  const item=v=>html`<div data-rule="${v.rule}">${rules[v.rule]}${v.caseId?html` · <code>${v.caseId}</code>`:""}</div>`;
  if (rows.length===1) return item(rows[0]);
  return html`<details><summary>${rules[rows[0].rule]} · ${rows.length} 个案例</summary>
    <div class="gate-cases">${rows.map(item)}</div></details>`;
}

function result({policy:p,status,blockers,verification},groups,issues) {
  const cap=(name,bps)=>bps===undefined?"":html`<span>${name} ≤ ${bps/100}%</span>`;
  return html`<div id="gate" tabindex="-1" data-gate="${status}">
    <div class="between"><h3>CI 回归检查 · ${labels[status]}</h3>
      <small>已配对 ${verification.cases.length} 对 · 至少 ${p.minPairs} 对</small></div>
    ${groups.size?html`<div class="gate-issues">${[...groups.values()].map(violations)}</div>`:""}
    ${blockers.map(key=>html`<div data-blocker="${key}">${issues[key]}</div>`)}
    <p class="caption">业务成功的案例不能变为失败或取消。以下为相对调整前允许的最大增幅。</p>
    <div class="gate-limits">
      ${cap("总费用和每次成功成本",p.maxCostBps)}${cap("单案例费用",p.maxCaseCostBps)}
      ${cap("输入 Token",p.maxInputBps)}${cap("重复待查量",p.maxReviewBps)}
    </div>
    ${p.caseIds?html`<details><summary>要求完全匹配的案例 · ${p.caseIds.length}</summary>
      <code>${p.caseIds.join(" · ")}</code></details>`:""}
  </div>`;
}

export function gatePanel(before,after,rates,text,reasons) {
  let report;
  if (text) {
    try { report=checkRegression(before,after,rates,text); }
    catch { /* A rejected document must never produce a decision. */ }
  }
  const issues={...reasons,min_pairs:"配对数量不足",case_set:"案例编号与指定集合不一致"};
  const groups=new Map();
  for (const row of report?.violations || []) {
    if (!groups.has(row.rule)) groups.set(row.rule,[]);
    groups.get(row.rule).push(row);
  }
  const invalid=text!==undefined && !report;
  const panel=html`<section class="panel">
    <h2>CI 回归检查</h2>
    <p class="caption">按策略独立核对业务结果和预算。费用持平也可能通过。要求检查重复量时，必须有完整出站记录。</p>
    <div class="manifest">
      <label class="btn">导入策略<input type="file" accept=".json" id="policy-file" aria-describedby="policy-hint"></label>
      <small id="policy-hint" role="status">${invalid?
        "导入失败。请检查策略格式、案例编号和数据范围，文件上限 1 MiB。":"可选 · 仅在本机读取 policy.json 并用当前配对重新计算。"}</small>
    </div>
    ${report?result(report,groups,issues):""}
  </section>`;
  return {panel,summary:summary(report,groups,issues,invalid),verification:report?.verification};
}
