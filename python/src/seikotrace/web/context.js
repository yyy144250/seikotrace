import {html,icon,stat,bytes,number,options,empty,badge,timestamp} from "./ui.js";

const patterns={unknown:"待补证据",none:"未见重复",isolated:"单次出现",concentrated:"集中在少数运行",recurring:"经常出现",occasional:"偶尔出现"};

function examples(records,name) {
  // Include partial runs for investigation, never count them as verified waste.
  const hits=[];
  for (const {run,flow} of records) {
    const sources=flow.sources.filter(s=>s.name===name && s.sentCopies);
    if (!sources.length) continue;
    hits.push({run,amount:sources.reduce((n,s)=>n+s.sentBytes,0)});
  }
  return hits.sort((a,b)=>b.amount-a.amount).slice(0,6).map(({run:r,amount})=>
    html`<button class="sample" data-run="${r.traceId}">
      <span>${timestamp(r.startedAt)}<small class="mono">${r.traceId.slice(0,10)}</small></span>
      ${badge(r.status)}<b>${bytes(amount)}</b>${icon("next")}</button>`);
}

function breakdown(t,records) {
  const samples=examples(records,t.name);
  const eligible=t.profile.eligibleRuns;
  const parts=[["首次发送",t.firstSeenBytes],["跨请求携带",t.carriedBytes],["同次重复",t.duplicateBytes]];
  return html`<div class="duo">
    <section class="panel">
      <div class="between"><h2 class="mono">${t.name}</h2><span class="demo">${patterns[t.profile.pattern]}</span></div>
      <p class="caption">工具调用 ${t.calls} 次 · 框架准备 ${bytes(t.preparedBytes)} · 已匹配发送 ${bytes(t.sentBytes)}</p>
      <div class="ranking">${parts.map(([label,n])=>html`<div>
        <div class="between"><b>${label}</b><b>${bytes(n)}</b></div>
        <div class="track"><i style="width:${100*n/(t.sentBytes||1)}%"></i></div></div>`)}</div>
      <p class="tip">${t.recommendation}</p>
      <div class="facts">
        <span>可核对运行中有重复<b>${eligible?t.affectedRuns+" / "+eligible:"—"}</b></span>
        <span>单次重复量 P95<b>${bytes(t.profile.p95Bytes)}</b></span>
        <span>重复待查<b>${eligible?bytes(t.reviewBytes):"—"}</b></span>
      </div>
      ${t.fields.length?html`<h3>已声明字段</h3><p class="caption">紧凑 JSON 值的近似大小，字段可能重叠，请勿相加。</p>
        <div class="tablewrap"><table><thead><tr><th>字段</th><th>随请求发送</th><th>重复待查</th></tr></thead>
        <tbody>${t.fields.map(f=>html`<tr><td><code>${f.name}</code></td><td>${bytes(f.sentCompactBytes)}</td>
          <td>${f.eligibleRuns?bytes(f.reviewCompactBytes):"—"}</td></tr>`)}</tbody></table></div>`:""}
    </section>
    <section class="panel"><h2>查看发送最多的运行</h2>
      <p class="caption">按该工具已匹配的字节数排序，含部分记录。点开看具体请求。</p>
      ${samples.length?samples:empty("暂无匹配","检查工具输出和出站观测。")}
    </section>
  </div>`;
}

export function contextPage({context:c,records,localHits},state) {
  const tool=c.tools.find(t=>t.name===state.tool) || c.tools[0];
  return html`<div class="stats panel">
    ${stat("context","已匹配发送",c.matchedRequests?bytes(c.sentBytes):"—",`${number(c.matchedRequests)} 次出站请求`)}
    ${stat("trace","重复待查",c.completeRuns?bytes(c.reviewBytes):"—","仅计出站证据完整的运行")}
    ${stat("check","出站完整",c.completeRuns+" / "+c.runs,`部分 ${c.partialRuns} · 未观测 ${c.unobservedRuns}`)}
    ${stat("help","未匹配消息",c.matchedRequests?number(c.unknownMessages):"—",`本地缓存命中记录 ${number(localHits)} 次`)}
  </div>
  <div class="between"><div><h2>哪些工具结果反复发送？</h2>
    <p class="caption">逐次运行统计，按重复量排序。多轮对话可能需要保留历史，字节数不能直接换算成费用。</p></div>
    ${tool?html`<div class="pick"><select id="tool" aria-label="选择工具">
      ${options(c.tools.map(t=>[t.name,t.name+" · "+(t.profile.eligibleRuns?bytes(t.reviewBytes):"待补证据")]),tool.name)}
    </select>${icon("down")}</div>`:""}</div>
  ${tool?breakdown(tool,records):empty("当前范围没有工具记录","检查 Agent 是否调用工具，或调整时间范围。")}`;
}
