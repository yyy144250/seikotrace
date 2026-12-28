import {summarize} from "./engine.js";
import {html, icon, labels, badge, options, usd, number, duration, timestamp, empty} from "./ui.js";

const pageSize=20;
const all=["","全部结果"];
const queryText = ({run:r})=>[r.traceId,...r.spans.flatMap(s=>[s.name,s.model,s.provider])].join(" ").toLowerCase();

export function runList(records,rates) {
  return html`<div class="tablewrap"><table class="runs">
    <thead><tr><th>开始时间</th><th>运行编号</th><th>模型</th><th>业务结果</th>
      <th>调用</th><th>Token</th><th>费用</th><th>耗时</th></tr></thead>
    <tbody>${records.map(({run:r})=>{
      const m=summarize([r],rates);
      const names=m.models.map(x=>x.model).join(" · ");
      return html`<tr data-run="${r.traceId}">
        <td>${timestamp(r.startedAt)}</td>
        <td><button class="link mono" title="${r.traceId}" data-run="${r.traceId}">${r.traceId.slice(0,10)}</button></td>
        <td><span class="clip" title="${names}">${names || "—"}</span></td>
        <td>${badge(r.status)}</td><td>${m.modelCalls}</td>
        <td>${m.metered?number(m.input+m.output):"—"}${m.metered>0 && m.metered<m.modelCalls?" *":""}</td>
        <td>${usd(m.costUsd)}${m.coverage==="partial"?" *":""}</td>
        <td>${duration(r.durationMs)}</td>
      </tr>`;
    })}</tbody></table></div>`;
}

export function runs({records},state,rates) {
  const {query,status,order}=state;
  const term=query.trim().toLowerCase();
  const filtered=records.filter(row=>(!status || row.run.status===status) && (!term || queryText(row).includes(term)));
  if (order==="duration") filtered.sort((a,b)=>b.run.durationMs-a.run.durationMs);
  const total=filtered.length, last=Math.max(0,Math.ceil(total/pageSize)-1);
  const page=Math.min(last,state.index);
  return html`<section class="panel">
    <div class="filters">
      <label class="search">${icon("search")}<input id="query" type="search" aria-label="搜索运行" placeholder="运行编号、模型、工具或步骤" value="${query}" maxlength="128"></label>
      <div class="pick"><select id="status" aria-label="业务结果">${options([all,...Object.entries(labels)],status)}</select>${icon("down")}</div>
      <div class="pick"><select id="order" aria-label="排序">${options([["time","最新开始"],["duration","耗时最长"]],order)}</select>${icon("down")}</div>
    </div>
    ${total ? runList(filtered.slice(page*pageSize,(page+1)*pageSize),rates) : empty("没有匹配的运行","检查关键词和业务结果筛选。")}
    <div class="between footer"><span class="caption">共 ${total} 次运行 · * 表示部分计量或计价</span>
      ${last?html`<div class="actions"><button class="btn" data-index="${page-1}" ${!page?"disabled":""}>上一页</button>
        <span>${page+1} / ${last+1}</span><button class="btn" data-index="${page+1}" ${page===last?"disabled":""}>下一页</button></div>`:""}
    </div></section>`;
}
