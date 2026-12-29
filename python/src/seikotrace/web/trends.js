import {diagnosisLimit} from "./rollup.js";
import {diagnosisPanel} from "./diagnosis.js";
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

const percent=value=>value.toLocaleString("zh-CN",{style:"percent",maximumFractionDigits:1});
const signed=value=>Math.abs(value)<5e-13?money(0):(value>0?"+":"−")+money(Math.abs(value));
const missing={
  window:["时段不足","请扩大查询范围，保留至少两个完整时段。"],
  sample:["样本不足","每段至少需要 10 次业务运行，请扩大查询范围。"],
  calls:["缺少模型调用","请确认两段都有模型调用，并检查采集配置。"],
  dropped:["记录不全","有步骤未记录，请先检查采集上限。"],
  metering:["用量不全","部分调用缺少用量，请检查模型返回的 Token 统计。"],
  pricing:["计价不全","请核对模型单价和缓存用量，补齐计价后再比较。"],
};

function guidance({signal,before,after,driver,status}) {
  const signals={
    calls:["每次运行的模型调用",p=>number(p.modelCalls/p.runs)+" 次","检查重试或循环调用。"],
    input:["每次调用的输入",p=>number(p.input/p.modelCalls)+" Token","检查上下文或工具返回内容。"],
    output:["每次调用的输出",p=>number(p.output/p.modelCalls)+" Token","检查回答长度和输出上限。"],
    cache:["输入中缓存读取占比",p=>percent(p.cached/p.input),"检查可复用的提示词前缀。"],
  };
  if (signal) {
    const [label,read,tip]=signals[signal];
    return html`${label}从 ${read(before)} 变为 ${read(after)}，可先${tip}`;
  }
  if (status==="stable") return before.costUsd===0?"前后两段的估算费用均为零。":"前后两段的估算费用变化未达 20%。";
  return driver==="volume"?"可对照分时趋势，检查业务运行次数的变化。":"可按模型和步骤查看费用分布，检查调用组合的变化。";
}

function comparison({before,after,deltaUsd,volumeUsd,unitUsd}) {
  const rows=[
    ["估算费用",p=>money(p.costUsd),deltaUsd],
    ["业务运行",p=>number(p.runs)+" 次",volumeUsd],
    ["每次运行费用",p=>money(p.perRunUsd),unitUsd],
  ];
  return html`<table aria-label="前后两段费用变化">
    <thead><tr><th>指标</th><th>前段</th><th>后段</th><th>费用影响</th></tr></thead>
    <tbody>${rows.map(([label,read,impact])=>html`<tr>
      <th scope="row">${label}</th><td>${read(before)}</td><td>${read(after)}</td><td>${signed(impact)}</td>
    </tr>`)}</tbody>
  </table>`;
}

function insightPanel({insight,periods},busy,diagnosis) {
  const {status,reason,before,after,change,driver,evidenceFrom}=insight;
  const index=periods.findIndex(p=>p.from===evidenceFrom && p.metrics);
  const label={increase:"费用上涨",decrease:"费用下降",stable:"费用平稳"}[status];
  const badge=reason?missing[reason][0]:label+(change==null || status==="stable"?"":" "+percent(Math.abs(change)));
  const focus=reason?"查看缺口时段":"查看后段峰值费用";
  const amount=driver==="volume"?"业务运行次数":"每次运行费用";
  const hours=before && (before.until-before.from)/3600000;
  const duration=hours<1?hours*60+" 分钟":hours%24===0?hours/24+" 天":hours+" 小时";
  return html`<section class="panel insight" data-insight="${status}" aria-label="成本洞察">
    <div class="insight-body">
      <div>
        <div class="actions"><h2>成本洞察</h2><span class="insight-badge">${badge}</span></div>
        ${driver?html`<h3>${amount}${status==="increase"?"增加":"减少"}对总费用影响最大</h3>`:""}
        <p class="caption">${reason?missing[reason][1]:guidance(insight)}</p>
      </div>
      ${reason?"":comparison(insight)}
    </div>
    ${before && after?html`<div class="insight-footer">
      <details>
        <summary>如何比较 · 前后各 ${duration}</summary>
        <p>前段 ${timeRange(before)} · ${number(before.runs)} 次运行</p>
        <p>后段 ${timeRange(after)} · ${number(after.runs)} 次运行</p>
        <p>以上为本地时间。只比较按 UTC 对齐的完整时段，空时段计入时长，总数为奇数时略过最早一个。</p>
        <p>每段至少 10 次运行，计价完整才比较。估算费用变化达到 20% 时标记为上涨或下降。前段费用为零时只比较金额。</p>
        <p>每次运行费用 = 估算费用 ÷ 业务运行次数，包含失败。运行量的影响按前段均价计算，均价变化的影响按后段运行次数计算。</p>
      </details>
      ${index<0?"":html`<div class="actions">
        ${reason?"":diagnosisLimit(insight)?html`<small>${diagnosisLimit(insight)}</small>`:
          html`<button class="btn" id="drivers" aria-expanded="${!!diagnosis}" ${busy?"disabled":""}>${diagnosis?"收起归因":"分析费用变化"}</button>`}
        <button class="link" id="cost-evidence" data-bucket="${index}" aria-label="${focus} · ${timeRange(periods[index])}" ${busy?"disabled":""}>${focus} ${icon("next")}</button>
      </div>`}
    </div>`:""}
    ${diagnosis?html`<div id="cost-diagnosis" tabindex="-1">
      ${diagnosis.error?html`<p role="alert">${diagnosis.error}</p>`:diagnosisPanel(diagnosis)}
      <small>收起后可重新读取两段明细。</small>
    </div>`:""}
  </section>`;
}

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

export function trends(summary,key,busy,diagnosis) {
  const b=summary.totals;
  if (!b.runs) return empty("当前范围没有运行","扩大查询时间范围，或稍后刷新。");
  return html`<div class="stats panel trend-stats">
    ${stat("trace","业务运行",headline(b.runs),html`成功 ${number(b.ok)} · 失败 ${number(b.error)}<br>取消 ${number(b.canceled)} · 未知 ${number(b.unknown)}`)}
    ${stat("chart","模型调用",headline(b.modelCalls),`${number(b.metered)} 次已报告用量`)}
    ${stat("token",partial(b,b.metered)?"部分 Token":"已报告 Token",b.metered?headline(b.input+b.output):"—",b.metered?html`输入 ${number(b.input)} · 输出 ${number(b.output)}
      <br>缓存输入 ${b.cacheReports?number(b.cached):"—"} · ${number(b.cacheReports)} 次`:"暂无用量报告")}
    ${stat("cost",partial(b,b.priced)?"已计价部分":"估算费用",money(b.costUsd),b.priced?`已计价 ${number(b.priced)} / ${number(b.modelCalls)} 次调用`:"未计价")}
  </div>
  ${b.dropped?html`<div class="notice">有 ${number(b.dropped)} 个步骤未记录，调用、用量与费用可能不完整。</div>`:""}
  ${insightPanel(summary,busy,diagnosis)}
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
