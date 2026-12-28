import {html, icon, stat, number, usd, timestamp, empty, options} from "./ui.js";

const measures={
  runs:["业务运行",b=>b.runs],
  error:["失败",b=>b.error],
  tokens:["Token",b=>b.metered?b.input+b.output:null],
  cost:["费用",b=>b.costUsd],
};
const unit={300000:"5 分钟",3600000:"1 小时",86400000:"1 天"};
const clock=new Intl.DateTimeFormat("zh-CN",{month:"2-digit",day:"2-digit",hour:"2-digit",
  minute:"2-digit",second:"2-digit",hourCycle:"h23"});
const local=ms=>clock.format(ms)+(ms%1000?"."+String(ms%1000).padStart(3,"0"):"");
const timeRange=({from,until})=>local(from)+" – "+local(until);
const partial=(b,count)=>count>0 && (count<b.modelCalls || b.dropped>0);
const tokenCount=b=>b.metered?number(b.input+b.output)+(partial(b,b.metered)?" *":""):"—";
// Keep very small estimates visible without showing floating-point noise on large subtotals.
function money(value) {
  if (value==null || value<0.01) return usd(value);
  const digits=value>=100?2:value>=1?4:6;
  return "$"+value.toLocaleString("en-US",{minimumFractionDigits:2,maximumFractionDigits:digits});
}
function headline(value) {
  if (value==null || value<1e9) return number(value);
  return html`<span title="${number(value)}">≈${number(value/1e8)} 亿</span>`;
}
const cost=b=>money(b.costUsd)+(partial(b,b.priced)?" *":"");

function chart({periods,source,step},key,busy) {
  const [label,measure]=measures[key];
  const values=periods.map(p=>p.metrics?measure(p.metrics):null);
  const peak=Math.max(...values);
  const format=key==="cost"?money:number;
  return html`<section class="panel plot trends">
    <div class="between"><h2>分时趋势</h2><div class="segment" aria-label="趋势指标">
      ${Object.entries(measures).map(([name,[text]])=>html`<button data-trend="${name}" aria-pressed="${name===key}">${text}</button>`)}
    </div></div>
    <p class="caption">每段 ${unit[step]}，按 UTC 对齐，首尾按查询范围截取。点击柱形查看该时段的运行记录。</p>
    ${values.every(v=>v===null)?empty(key==="cost"?"暂无可计价的调用":"暂无用量报告","切换到业务运行或失败查看次数。"):
      html`<div class="chart">
        <div class="scale"><span>${peak?format(peak):""}</span><span>${peak>1?format(key==="cost"?peak/2:Math.round(peak/2)):""}</span><span>0</span></div>
        <div class="columns" data-dense="${periods.length>48}" data-measure="${key}">${periods.map((period,i)=>{
          const b=period.metrics;
          if (!b) return html`<span class="column" title="${timeRange(period)} · 没有运行"></span>`;
          const v=values[i];
          const text=key==="cost"?cost(b):key==="tokens"?tokenCount(b):number(v);
          const hint=timeRange(period)+" · "+label+" "+text+" · 查看明细";
          return html`<button class="column" id="bar-${i}" data-bucket="${i}" title="${hint}" aria-label="${hint}" ${busy?"disabled":""}>
            ${v===null?html`<i class="missing"></i>`:html`<i style="height:${peak?v/peak*100:0}%"></i>`}
          </button>`;
        })}</div>
      </div>
      <div class="between axis"><span>${timestamp(source.from)}</span><span>${timestamp(source.until)}</span></div>
      <p class="caption">空白处没有运行。${values.some((v,i)=>v===null && periods[i].metrics)?"斜纹表示缺少该指标的数据。":""}</p>`}
  </section>`;
}

function ledger(periods,busy) {
  return html`<section class="panel">
    <div class="between"><h2>时段明细</h2><small>仅列出有运行的时段 · 最新在前</small></div>
    <p class="caption">— 表示没有数据，* 表示只统计了部分调用。明细按需读取，每次最多 10,000 条、32 MiB。</p>
    <div class="tablewrap"><table class="ledger history">
      <thead><tr><th>时段 · 本地时间</th><th>业务运行</th><th>失败</th><th>已计量 / 模型调用</th><th>已报告 Token</th><th>估算费用</th><th>记录</th></tr></thead>
      <tbody>${periods.map((p,i)=>{
        const b=p.metrics;
        if (!b) return "";
        const range=timeRange(p);
        return html`<tr>
          <td>${range}</td>
          <td data-label="业务运行">${number(b.runs)}</td>
          <td data-label="失败" class="${b.error?"failures":""}">${number(b.error)}</td>
          <td data-label="已计量 / 模型调用">${number(b.metered)} / ${number(b.modelCalls)}</td>
          <td data-label="已报告 Token">${tokenCount(b)}</td>
          <td data-label="估算费用">${cost(b)}</td>
          <td><button class="link" id="period-${i}" data-bucket="${i}" aria-label="查看 ${range} 的明细" ${busy?"disabled":""}>查看明细 ${icon("next")}</button></td>
        </tr>`;
      }).reverse()}</tbody>
    </table></div>
  </section>`;
}

export function trends(summary,key,busy) {
  const b=summary.totals;
  if (!b.runs) return empty("当前范围没有运行","扩大查询时间范围，或稍后刷新。");
  return html`<div class="stats panel trend-stats">
    ${stat("trace","业务运行",headline(b.runs),html`成功 ${number(b.ok)} · 失败 ${number(b.error)}<br>取消 ${number(b.canceled)} · 未知 ${number(b.unknown)}`)}
    ${stat("chart","模型调用",headline(b.modelCalls),`${number(b.metered)} 次已报告用量`)}
    ${stat("token",partial(b,b.metered)?"已计量 Token（部分）":"已报告 Token",b.metered?headline(b.input+b.output):"—",b.metered?html`输入 ${number(b.input)} · 输出 ${number(b.output)}
      <br>其中缓存输入 ${b.cacheReports?number(b.cached):"—"}（${number(b.cacheReports)} 次报告）`:"暂无用量报告")}
    ${stat("cost",partial(b,b.priced)?"已计价部分":"估算费用",money(b.costUsd),b.priced?`已计价 ${number(b.priced)} / ${number(b.modelCalls)} 次调用`:"未计价")}
  </div>
  ${b.dropped?html`<div class="notice">有 ${number(b.dropped)} 个步骤未记录，调用、用量与费用可能不完整。</div>`:""}
  ${chart(summary,key,busy)}
  ${ledger(summary.periods,busy)}`;
}

export function narrow(ranges,busy) {
  return html`<div class="actions narrow">
    <label for="slice">按更短时段重试${ranges.at(-1).until-ranges[0].from>300000?"（最多 5 分钟）":""}</label>
    <select id="slice">${options(ranges.map((r,i)=>[i,timeRange(r)]),0)}</select>
    <button class="primary" id="retry" ${busy?"disabled":""}>查看明细</button>
    <button class="btn" id="dismiss" ${busy?"disabled":""}>取消</button>
  </div>`;
}
