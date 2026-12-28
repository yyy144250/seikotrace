import {compareContext} from "./engine.js";
import {html,labels,icon,options,timestamp,number,usd,bytes,empty} from "./ui.js";

const messages={
  observed:["这组样本的重复量、发送量和费用都下降了","两次业务运行均成功。继续用更多相同案例检查稳定性。"],
  regression:["优化后业务没有成功","先检查是否裁掉了必要信息，即使费用下降也要先解决这个问题。"],
  inconclusive:["暂时无法判断优化效果",""],
  not_observed:["没有同时观察到重复量、发送量和费用下降","查看分项变化，检查优化的目标是否一致。"]
};
const reasons={
  no_success:"至少一侧没有成功案例", regression:"原本成功的任务未成功",
  unknown_outcome:"业务结果未知", incomplete_cost:"调用计量或计价不全", model_mix_changed:"模型或调用比例不同"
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
    ${c.tools.length?html`<h3>工具变化</h3>${c.tools.map(t=>html`<div class="between tool-delta">
       <code>${t.name}</code><span>重复 ${delta(t.reviewDeltaBytes,bytes)} · 发送 ${delta(t.sentDeltaBytes,bytes)}</span></div>`)}`:""}
  </section>`;
}

export function compare({records},state,rates) {
  if(records.length<2) return empty("至少需要两次运行","请选择同一应用、环境和操作下的两次独立运行，或放宽时间范围。");
  const entries=records.map(({run:r})=>[r.traceId,`${r.traceId.slice(0,10)} · ${timestamp(r.startedAt)} · ${labels[r.status]}`]);
  const before=records.find(r=>r.run.traceId===state.before);
  const after=records.find(r=>r.run.traceId===state.after);
  const valid=before && after && before!==after;
  function pick(key,label,r) {
    return html`<div><label for="${key}">${label}</label>
      <div class="pick"><select id="${key}">${options([["","选择运行"],...entries],r?.run.traceId||"")}</select>${icon("down")}</div>
      ${r?html`<button class="link mono" data-run="${r.run.traceId}">${r.run.traceId} ${icon("next")}</button>`:""}
    </div>`;
  }
  return html`<section class="panel">
    <h2>选择同一业务案例的两次运行</h2>
    <p class="caption">请核对输入和验收条件。日志不保存正文，无法自动确认两个输入是否相同。</p>
    <div class="pair">${pick("before","调整前",before)}${pick("after","调整后",after)}</div>
    <div class="actions"><button id="confirm" class="primary" ${valid&&!state.confirmed?"":"disabled"}>
      ${valid&&state.confirmed?"已确认同一案例":"确认同一案例并对比"}</button>
      ${before && before===after?html`<small>请换一条不同的运行记录。</small>`:""}
    </div>
  </section>${valid && state.confirmed?comparison(before,after,rates):""}`;
}
