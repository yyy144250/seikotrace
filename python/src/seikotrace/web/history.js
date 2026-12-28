import {summarize} from "./engine.js";
import {html,number,usd,timestamp} from "./ui.js";

// Use the server clock and the exact queried window. For an offline journal
// with "all" selected, bound the display by the first and last observed run.
export function buckets(records,range,rates) {
  const from=range?.from ?? records.at(-1).run.startedAt;
  const until=range?.until ?? records[0].run.startedAt+1;
  const span=until-from;
  const hour=3600000,day=24*hour;
  const step=span<=hour ? hour/12 : span<=day ? hour : Math.ceil(span/(30*day))*day;
  const groups=Array.from({length:Math.ceil(span/step)},()=>[]);
  for (const {run} of records) {
    if (run.startedAt>=from && run.startedAt<until) groups[Math.floor((run.startedAt-from)/step)].push(run);
  }
  const unit=step<hour?"5 分钟":step===hour?"1 小时":(step/day)+" 天";
  const periods=groups.map((runs,i)=>({
    from:from+i*step,until:Math.min(until,from+(i+1)*step),
    metrics:runs.length?summarize(runs,rates):null,
  }));
  return {periods,unit};
}

export function history(records,range,rates) {
  const {periods,unit}=buckets(records,range,rates);
  const peak=Math.max(1,...periods.map(p=>p.metrics?.runs??0));
  return html`<p class="caption">每段 ${unit}，按运行开始时间汇总。仅统计所选范围，空白时段没有记录。星号表示只有部分数据。</p>
    <div class="tablewrap"><table class="ledger history">
      <thead><tr><th>时间段 · 本地时间</th><th>业务运行</th><th>成功</th><th>模型调用</th><th>已报告 Token</th><th>估算费用</th></tr></thead>
      <tbody>${periods.reverse().map(({from,until,metrics:m})=>html`<tr>
        <td>${timestamp(from)} – ${timestamp(until)}</td>
        ${m?html`<td data-label="业务运行"><div class="volume"><span class="track"><i style="width:${m.runs*100/peak}%"></i></span>${number(m.runs)}</div></td>
          <td data-label="成功">${number(m.ok)}</td><td data-label="模型调用">${number(m.modelCalls)}</td>
          <td data-label="已报告 Token">${m.metered?number(m.input+m.output):"—"}${m.metered && (m.metered<m.modelCalls||m.dropped)?" *":""}</td>
          <td>${usd(m.costUsd)}${m.coverage==="partial"?" *":""}</td>`:html`<td colspan="5"><small>无记录</small></td>`}
      </tr>`)}</tbody>
    </table></div>`;
}
