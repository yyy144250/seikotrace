import {compareContext,verifyOptimization} from "./engine.js";
import {codePanel} from "./locations.js";
import {gatePanel} from "./gate.js";
import {html,labels,icon,badge,timestamp,number,usd,bytes,empty,options} from "./ui.js";

const messages={
  observed:["这组样本的重复量、发送量和费用都下降了","两次业务运行均成功。继续用更多相同案例检查稳定性。"],
  regression:["优化后业务没有成功","先检查是否裁掉了必要信息，即使费用下降也要先解决这个问题。"],
  inconclusive:["暂时无法判断优化效果",""],
  not_observed:["没有同时观察到重复量、发送量和费用下降","查看分项变化，检查优化的目标是否一致。"]
};
const reasons={
  no_success:"至少一侧没有成功案例", regression:"原本成功的任务未成功",
  unknown_outcome:"业务结果未知", incomplete_cost:"调用计量或计价不全", model_mix_changed:"模型或调用比例不同",
  local_cache:"存在本地缓存命中", incomplete_context:"出站记录不完整", canceled:"存在取消的运行"
};
const delta=(value,format)=>value==null?"—":(value<0?"−":value>0?"+":"")+format(Math.abs(value));
const input=m=>m.modelCalls && !m.dropped && m.metered===m.modelCalls ? m.input:null;
const cost=m=>m.coverage==="full"?m.costUsd:null;

function comparison(before,after,rates) {
  // The user supplies the pairing, never infer identical business cases from labels.
  const side=record=>[{caseId:"selected",record}];
  const c=compareContext(side(before),side(after),rates);
  const m=c.business;
  const issues=m.blockers.map(b=>reasons[b]);
  if (!c.contextComplete) issues.push("出站记录不完整");
  const hit=before.flow.localHits || after.flow.localHits;
  if (hit) issues.push("本地缓存命中，无法单独归因于上下文调整");
  const verdict=hit && c.verdict!=="regression"?"inconclusive":c.verdict;
  const [title,note]=messages[verdict];
  const a=m.before,b=m.after;
  const row=(name,x,y,d,format)=>html`<tr><td>${name}</td><td>${format(x)}</td><td>${format(y)}</td>
      <td><b>${hit?"—":delta(d,format)}</b></td></tr>`;
  return html`<section class="panel result" data-verdict="${verdict}">
    <h2>${title}</h2>
    <p class="caption">${note}${issues.length?issues.join(" · "):""}</p>
    <div class="tablewrap"><table class="ledger">
      <thead><tr><th>同一案例</th><th>调整前</th><th>调整后</th><th>变化</th></tr></thead>
      <tbody>
        <tr><td>业务结果</td><td>${labels[before.run.status]}</td><td>${labels[after.run.status]}</td><td>—</td></tr>
        ${row("重复待查",c.before.completeRuns?c.before.reviewBytes:null,c.after.completeRuns?c.after.reviewBytes:null,c.reviewDeltaBytes,bytes)}
        ${row("工具发送",c.before.completeRuns?c.before.sentBytes:null,c.after.completeRuns?c.after.sentBytes:null,c.sentDeltaBytes,bytes)}
        ${row("输入 Token",input(a),input(b),m.cases[0].inputDelta,number)}
        ${row("模型调用",a.modelCalls,b.modelCalls,b.modelCalls-a.modelCalls,number)}
        ${row("估算费用",cost(a),cost(b),m.costDeltaUsd,usd)}
      </tbody></table></div>
    <p class="caption">变化 = 调整后 − 调整前。两次使用同一张价格表。仅显示完整指标，单组结果不代表长期收益。</p>
    ${toolChanges(c.tools)}
  </section>`;
}

function toolChanges(tools,point) {
  // Repeated bytes are part of sent bytes. Rank by the larger change without adding them.
  const impact=t=>Math.max(Math.abs(t.reviewDeltaBytes),Math.abs(t.sentDeltaBytes));
  const ranked=[...tools].sort((a,b)=>impact(b)-impact(a));
  return ranked.length?html`<h3>工具变化</h3>${ranked.map((t,i)=>html`<div class="between tool-delta${i===0 && ranked.length>1 && impact(t)?" strongest":""}">
    <div><code>${t.name}</code>${point?.("tool",t.name)}</div><span>重复 ${delta(t.reviewDeltaBytes,bytes)} · 发送 ${delta(t.sentDeltaBytes,bytes)}</span></div>`)}`:"";
}

function verification(v,point) {
  const a=v.before,b=v.after;
  const target=v.goal==="context"?"总费用、每次成功成本、重复量和发送量":"总费用和每次成功成本";
  const titles={
    observed:`这 ${a.runs} 对案例的${target}均下降`,
    not_observed:v.deltaUsd>0?"估算总费用上升":v.perSuccessDeltaUsd>0?"每次成功成本上升":`${target}未同时下降`,
    regression:"调整后有原本成功的案例未成功",
    inconclusive:"证据不足，暂时无法确认优化效果"
  };
  const row=(name,key,d,format=number)=>html`<tr><td>${name}</td>
    <td data-label="调整前">${format(a[key])}</td><td data-label="调整后">${format(b[key])}</td>
    <td><b>${delta(d,format)}</b></td></tr>`;
  return html`<section class="panel result" id="verification" tabindex="-1" data-verdict="${v.verdict}">
    <h2>${titles[v.verdict]}</h2>
    ${v.blockers.length?html`<p class="notice">阻断项 · ${v.blockers.map(k=>reasons[k]).join(" · ")}</p>`:""}
    <div class="verify-lead">
      <div><small>业务成功</small><strong>${a.ok} / ${a.runs} → ${b.ok} / ${b.runs}</strong></div>
      <div><small>估算总费用</small><strong>${usd(a.costUsd)} → ${usd(b.costUsd)}</strong></div>
      <div><small>总费用变化率</small><strong>${delta(v.change,x=>(x*100).toFixed(2)+"%")}</strong></div>
    </div>
    <p class="caption">使用同一价格表。变化 = 调整后 − 调整前。</p>
    <div class="tablewrap"><table class="ledger verification">
      <thead><tr><th>配对汇总</th><th>调整前</th><th>调整后</th><th>变化</th></tr></thead>
      <tbody>
        ${row("估算总费用","costUsd",v.deltaUsd,usd)}
        ${row("每次成功成本","perSuccessUsd",v.perSuccessDeltaUsd,usd)}
        ${row("成功次数","ok",b.ok-a.ok)}
        ${row("模型调用","modelCalls",b.modelCalls-a.modelCalls)}
        ${row("输入 Token","input",a.input==null||b.input==null?null:b.input-a.input)}
        ${row("重复待查","reviewBytes",v.reviewDeltaBytes,bytes)}
        ${row("工具发送","sentBytes",v.sentDeltaBytes,bytes)}
      </tbody></table></div>
    <p class="caption">每次成功成本 = 估算总费用 ÷ 成功次数，包含失败开销。— 表示无法计算。样本变化不代表长期收益。</p>
    ${toolChanges(v.tools,point)}
  </section>`;
}

function pairedCases(state,byId,used,rates) {
  const {pairs,goal,pendingChecks}=state;
  // A rolling time filter can expire an older trace while the user inspects a case.
  const stale=used.size!==pairs.length*2 || [...used].some(id=>!byId.has(id));
  const draft=state.before || state.after;
  const imported=pairs.some(p=>!p.manual);
  const ready=!stale && !draft && (pairs.length>=2 || imported);
  const side=key=>pairs.map(p=>({caseId:p.caseId,record:byId.get(p[key])}));
  let v,code,gate,overflow=false;
  if (ready && state.confirmed) {
    const before=side("before"),after=side("after");
    try {
      gate=gatePanel(before,after,rates,state.checks.policy,reasons);
      v=gate.verification?.goal===goal?gate.verification:verifyOptimization(before,after,rates,goal);
      code=codePanel(after.map(c=>c.record),state.checks.code,"候选");
    }
    catch (error) {
      if (!(error instanceof RangeError)) throw error;
      overflow=true;
    }
  }
  const cases=new Map(v?.cases.map(c=>[c.caseId,c]));
  function link(label,id) {
    const record=byId.get(id);
    return html`<div><small>${label} · ${record?timestamp(record.run.startedAt):"已超出范围"}</small>
      ${record?html`<button class="mono link" data-run="${id}">${id} ${icon("next")}</button>`:html`<code>${id}</code>`}</div>`;
  }
  return html`${v?html`${gate.summary}${verification(v,code.point)}${gate.panel}${code.panel}`:""}<section class="panel">
    <div class="between">
      <div class="actions"><h2>${imported?"清单候选 "+state.candidate+" · ":"已确认 "}${pairs.length} 对案例</h2>
        ${pairs.length?html`<button class="link" id="clear-pairs">清空配对</button>`:""}</div>
      <div class="segment" aria-label="验证目标">
        ${[["cost","降低费用"],["context","精简上下文"]].map(([key,title])=>html`<button data-goal="${key}" aria-pressed="${goal===key}">${title}</button>`)}
      </div>
    </div>
    <p class="caption">检查业务是否退化、总费用和每次成功成本是否下降。${goal==="context"?"同时检查工具重复量和发送量是否下降。":""}</p>
    ${!v && imported?html`<p class="caption">请核对清单，确认相同输入和验收条件后再验证。</p>
      ${pendingChecks?html`<div id="pending-checks" class="manifest" role="status">
        <span>已选 · 案例清单${pendingChecks.policy?" · CI 策略":""}${pendingChecks.code?" · 代码清单":""}</span>
        ${pendingChecks.policy || pendingChecks.code?html`<button class="link" id="cancel-checks">只保留配对</button>
          <small>点击验证后才会核对附加文件。编辑配对将取消附加文件。</small>`:""}
      </div>`:""}`:""}
    ${stale?html`<p class="notice">存在重复或已超出范围的运行，请移除对应案例并重新配对。</p>`:""}
    ${v?"":html`<div class="actions verify-actions">
      <button class="primary" id="verify" ${ready&&!v?"":"disabled"}>${v?"已验证":"验证"} ${pairs.length} 对案例</button>
      ${draft?html`<small>请先加入或清空当前选择。</small>`:!ready && pairs.length<2?html`<small>至少确认两对案例，每条运行只能使用一次。</small>`:""}
    </div>`}
  </section>
  ${overflow?html`<p class="notice" id="verification" tabindex="-1">统计范围过大，请移除部分案例后重试。</p>`:""}
  ${pairs.length?html`<section class="panel">
    <h2>${v?"逐对核查":"配对清单"}</h2>
    ${pairs.map(({before,after,caseId},i)=>{
      const c=cases.get(caseId);
      const regressed=c?.before==="ok" && (c.after==="error" || c.after==="canceled");
      return html`<div class="case-row">
        <b>${caseId}</b>${link("调整前",before)}${link("调整后",after)}
        ${c?html`<div class="case-result">
          <div>${badge(c.before)} ${icon("next")} ${badge(c.after)} ${regressed?html`<b>业务退化</b>`:""}</div>
          <small>费用 ${delta(c.costDeltaUsd,usd)} · 输入 ${delta(c.inputDelta,number)} Token</small>
        </div>`:""}
        <button class="btn" data-remove-pair="${i}" aria-label="移除案例 ${i+1}">移除</button>
      </div>`;
    })}
  </section>`:""}`;
}

export function compare({records},state,rates) {
  if(records.length<2 && !(state.multiple && state.pairs.length)) return empty("至少需要两次运行","请选择同一应用、环境和操作下的两次独立运行，或放宽时间范围。");
  const {multiple}=state;
  const byId=new Map(records.map(r=>[r.run.traceId,r]));
  const used=new Set(multiple?state.pairs.flatMap(p=>[p.before,p.after]):[]);
  const before=byId.get(state.before),after=byId.get(state.after);
  const full=multiple && state.pairs.length>=500;
  const reused=used.has(state.before) || used.has(state.after);
  const valid=before && after && before!==after && !reused;
  const entries=records.map(({run:r})=>[r.traceId,
    `${used.has(r.traceId)?"已使用 · ":""}${r.traceId.slice(0,10)} · ${timestamp(r.startedAt)} · ${labels[r.status]}`]);
  function pick(key,label,r) {
    return html`<div><label for="${key}">${label}</label>
      <div class="pick"><select id="${key}"><option value="">选择运行</option>
        ${entries.map(([id,name])=>html`<option value="${id}" ${id===state[key]?"selected":""}
          ${used.has(id)?"disabled":""}>${name}</option>`)}
      </select>${icon("down")}</div>
      ${r?html`<button class="link mono" data-run="${r.run.traceId}">${r.run.traceId} ${icon("next")}</button>`:""}
    </div>`;
  }
  const form=html`<section class="panel">
    <div class="between">
      <h2>选择同一业务案例的两次运行</h2>
      <div class="segment" aria-label="对比方式">
        <button data-mode="single" aria-pressed="${!multiple}">单个案例</button>
        <button data-mode="multiple" aria-pressed="${multiple}">多个案例</button>
      </div>
    </div>
    <p class="caption">请核对输入和验收条件。日志不保存正文，无法自动确认两个输入是否相同。</p>
    ${multiple?html`<p class="caption">手选案例以 case-1、case-2 等编号。刷新数据或切换范围将清空配对。</p>`:""}
    ${multiple && !state.pairs.length && !before && !after?html`<div class="manifest">
      <label>清单候选 <select id="candidate">${options([["optimized","optimized"],["clipped","clipped"]],state.candidate)}</select></label>
      <label class="btn">从清单配对<input type="file" multiple accept=".json" id="case-file" aria-describedby="manifest-hint"></label>
      <small id="manifest-hint" role="status">在本机选择一份案例清单，可同时选择 policy.json 和 code.json，每份不超过 1 MiB。按 baseline 和 ${state.candidate} 配对。须载入清单引用的全部运行。${state.candidate==="clipped"?"只验证含 clipped 的案例。":""}</small>
    </div>`:""}
    <div class="pair">${pick("before","调整前",before)}${pick("after","调整后",after)}</div>
    <div class="actions">
      ${multiple?html`<button id="add-pair" class="primary" ${valid && !full?"":"disabled"}>确认同一案例并加入</button>
        ${state.before || state.after?html`<button class="btn" id="clear-pair">清空当前选择</button>`:""}`:
        html`<button id="confirm" class="primary" ${valid&&!state.confirmed?"":"disabled"}>
          ${valid&&state.confirmed?"已确认同一案例":"确认同一案例并对比"}</button>`}
      ${full?html`<small>每次最多验证 500 对，请先移除部分案例。</small>`:""}
      ${reused?html`<small>运行已加入其他配对，请重新选择。</small>`:before && before===after?html`<small>请换一条不同的运行记录。</small>`:""}
    </div>
  </section>`;
  const controls=multiple && state.confirmed?html`<details class="case-editor">
    <summary>调整配对或切换到单个案例</summary>${form}</details>`:form;
  return html`${controls}${multiple?pairedCases(state,byId,used,rates):valid && state.confirmed?comparison(before,after,rates):""}`;
}
