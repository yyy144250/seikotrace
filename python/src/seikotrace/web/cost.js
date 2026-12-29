import {html,stat,number,usd,empty} from "./ui.js";
import {history} from "./history.js";
import {splitPeriods} from "./cost-split.js";

const kinds={tool:"工具",step:"步骤",model:"模型"};
const dimensions={models:"按模型",stages:"按步骤",time:"按时间",split:"分段归因"};
function breakdown(rows,total,stages) {
  if (!rows.length) return empty("没有模型调用","工具调用和本地步骤不会产生模型估价。");
  return html`<div class="tablewrap"><table class="ledger breakdown">
    <thead><tr><th>${stages?"直属步骤":"模型 / 供应商"}</th><th>覆盖计价</th><th>输入</th><th>缓存读取</th>
      <th>输出</th><th>推理</th><th>估算费用</th></tr></thead>
    <tbody>${rows.map(row=>html`<tr>
      <td><b class="mono">${stages?row.name:row.model}</b><small>${stages?kinds[row.kind]:row.provider}</small></td>
      <td data-label="覆盖计价">${row.priced} / ${row.modelCalls}</td><td data-label="输入">${row.metered?number(row.input):"—"}</td>
      <td data-label="缓存读取">${row.cacheReports?number(row.cached):"—"}</td><td data-label="输出">${row.metered?number(row.output):"—"}</td>
      <td data-label="推理">${row.reasoningReports?number(row.reasoning):"—"}</td>
      <td><b>${usd(row.costUsd)}</b>${total>0 && row.priced?html`<div class="track">
        <i style="width:${100*row.costUsd/total}%"></i></div>`:""}</td>
    </tr>`)}</tbody>
  </table></div>`;
}

export function cost({metrics:m,records},state,rates,range) {
  const key=state.dimension;
  const split=key==="split"?splitPeriods(records,state.split,rates):null;
  const gaps=[
    [m.modelCalls-m.metered,"次未报告用量"], [m.missingRate,"次缺少单价"],
    [m.missingCache,"次缺少缓存拆分"], [m.dropped,"条步骤未记录"], [m.unknown,"次业务结果未知"]
  ].filter(([n])=>n).map(([n,label])=>n+" "+label);
  return html`<div class="panel stats">
    ${stat("cost",m.coverage==="partial"?"已计价部分":"估算费用",usd(m.costUsd),`已计价 ${m.priced}/${m.modelCalls} 次调用`)}
    ${stat("check","每次成功成本",usd(m.perSuccessUsd),`成功 ${m.ok}/${m.runs} 次 · 含失败开销`)}
    ${stat("token","已报告输入",m.metered?number(m.input):"—",`含缓存 ${m.cacheReports?number(m.cached):"未知"} · ${m.cacheReports} 次上报`)}
    ${stat("token","已报告输出",m.metered?number(m.output):"—",`含推理 ${m.reasoningReports?number(m.reasoning):"未知"} · ${m.reasoningReports} 次上报`)}
  </div>
  <section class="panel">
    <div class="between"><h2>费用分布</h2><div class="segment cost-tabs">
      ${Object.entries(dimensions).map(([k,label])=>html`<button data-dimension="${k}" aria-pressed="${k===key}">${label}</button>`)}
    </div></div>
    ${split?html`${split.controls}<div id="split-preview" class="actions" aria-live="polite">${split.preview}</div>`:html`
    ${key!=="time"?html`<p class="caption">${key==="stages"?"只归到模型调用的直属父步骤，没有父步骤时归到自身。":"按供应商与模型精确匹配单价。"}条形表示已计价小计中的占比。</p>`:""}
    ${gaps.length?html`<p class="notice">${gaps.join(" · ")}。未知项显示为 —，不会当作零费用。</p>`:""}
    ${key==="time"?history(records,range,rates):breakdown(m[key],m.costUsd,key==="stages")}
    <p class="caption">实际计量覆盖 ${m.metered}/${m.modelCalls} 次。缓存和推理已包含在输入和输出内，仅汇总上报值。</p>`}
  </section>
  ${split?.result?html`<div id="split-result" tabindex="-1">${split.result}</div>`:""}
  ${split?.locations}
  <section class="panel"><h2>费用怎么算？</h2>
    <p class="caption">每次成功成本 = 全部调用的估算费用 ÷ 成功的业务运行次数。缺少计价、结果未知或没有成功时不计算。</p>
    ${rates.length?html`<details><summary>查看本次价格表 · 美元 / 百万 Token</summary>
      <div class="tablewrap"><table class="ledger"><thead><tr><th>供应商 / 模型</th><th>普通输入</th><th>缓存输入</th><th>输出</th></tr></thead>
      <tbody>${rates.map(r=>html`<tr><td><code>${r.provider} / ${r.model}</code></td>
        <td>${usd(r.input)}</td><td>${usd(r.cached)}</td><td>${usd(r.output)}</td></tr>`)}</tbody></table></div></details>`:
      html`<p class="notice">启动时加上 <code>--rates rates.json</code>，即可用自己的价格表估算已有记录。</p>`}
  </section>`;
}
