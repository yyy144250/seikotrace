import {html, icon, number, usd, bytes, stat, timestamp, empty} from "./ui.js";
import {runList} from "./runs.js";

const series = {tokens:"输入 Token", time:"耗时 (ms)", tools:"工具发送 (B)"};
function measure({run,flow}, key) {
  if (key === "time") return run.durationMs;
  if (key === "tools") return flow.events.some(e=>e.stage==="sent")
    ? flow.sources.reduce((sum,s)=>sum+s.sentBytes,0) : null;
  const metered = run.spans.filter(s=>s.usage);
  return metered.length ? metered.reduce((sum,s)=>sum+s.usage.input,0) : null;
}

function chart(records,key) {
  const rows = records.slice(0,24).reverse();
  const values = rows.map(record=>measure(record,key));
  const ceiling = Math.max(1,...values);
  return html`<section class="panel plot">
    <div class="between"><h2>最近运行</h2><div class="segment">
    ${Object.entries(series).map(([id,label])=>html`<button data-series="${id}" aria-pressed="${key===id}">${label.split(" ")[0]}</button>`)}
    </div></div>
    <div class="caption">${series[key]} · 每柱一次，显示最近 ${rows.length} 次</div>
    ${values.every(v=>v==null) ? empty("未获得计量","切换到耗时，或检查框架与出站钩子。") :
      html`<div class="chart">
        <div class="scale"><span>${number(ceiling)}</span><span>${number(Math.round(ceiling/2))}</span><span>0</span></div>
        <div class="columns">${rows.map(({run},i)=>{
          const value=values[i];
          const hint=timestamp(run.startedAt)+" · "+(value==null?"未记录":number(value)+" "+series[key]);
          return html`<button class="column" title="${hint}" aria-label="${hint}" data-run="${run.traceId}">
            <i class="${run.status}" style="height:${value==null ? 0 : value/ceiling*100}%"></i>
          </button>`;
        })}</div>
      </div>
      <div class="between axis"><span>${timestamp(rows[0].run.startedAt)}</span>
        ${rows.length>1?timestamp(rows.at(-1).run.startedAt):""}</div>`}
    <div class="legend"><span class="ok">成功</span><span class="error">失败</span><span class="unknown">其他结果</span></div>
  </section>`;
}

function hotspots(ctx) {
  const tools = ctx.tools.filter(t=>t.reviewBytes>0).slice(0,3);
  return html`<section class="panel hot">
    <div class="between"><h2>重复携带</h2><button class="link" data-page="context">查看工具 ${icon("next")}</button></div>
    <div class="caption">可复核的重复内容 · ${ctx.completeRuns}/${ctx.runs} 次出站完整</div>
    ${tools.length ? html`<div class="ranking">${tools.map(t=>html`<div>
      <div class="between"><b class="mono">${t.name}</b><b>${bytes(t.reviewBytes)}</b></div>
      <div class="track"><i style="width:${100*t.reviewBytes/ctx.reviewBytes}%"></i></div>
    </div>`)}</div>
    <p class="tip">${tools[0].recommendation}</p>` :
    empty(ctx.completeRuns?"未观察到重复":"出站证据不足",ctx.completeRuns?"仅统计可完整核对的运行。":"检查 HTTP 观测、重试或未归属的工具结果。")}
  </section>`;
}

export function overview({records,metrics:m,context},state,rates) {
  return html`<div class="stats panel">
    ${stat("trace","业务运行",number(m.runs),`成功 ${m.ok} · 失败 ${m.error} · 其他 ${m.canceled+m.unknown}`)}
    ${stat("token","已报告 Token",m.metered?number(m.input+m.output):"—",`计量覆盖 ${m.metered}/${m.modelCalls} 次调用`)}
    ${stat("cost",m.coverage==="partial"?"已计价部分":"估算费用",usd(m.costUsd),m.priced?`已计价 ${m.priced}/${m.modelCalls} 次调用`:"未计价")}
    ${stat("context","重复待查",context.completeRuns?bytes(context.reviewBytes):"—",`已匹配工具内容 ${bytes(context.sentBytes)}`)}
  </div>
  <div class="duo">${chart(records,state.series)}${hotspots(context)}</div>
  <section class="panel"><div class="between"><h2>最近记录</h2>
    <button class="link" data-page="runs">查看全部 ${icon("next")}</button></div>
    ${runList(records.slice(0,5),rates)}
  </section>`;
}
