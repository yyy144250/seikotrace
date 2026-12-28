import {contextTimeline} from "./engine.js";
import {report} from "./model.js";
import {html,icon,empty,stat,badge,timestamp,number,bytes,usd,duration} from "./ui.js";

const kinds={model:"模型",step:"步骤",tool:"工具"};
function waterfall(run,flow) {
  const tree = new Map(run.spans.map(s=>[s.id,s]));
  const spans = [...tree.values()].sort((a,b)=>a.startMs-b.startMs);
  function depth(s) {
    let n=0;
    while(s.parentId && n<5){n++;s=tree.get(s.parentId);}
    return n;
  }
  const total=run.durationMs || 1;
  return html`<section class="panel">
    <div class="between"><h2>调用时间线</h2><small>从开始到结束 · ${duration(run.durationMs)}</small></div>
    <div class="caption">按开始时间排列，缩进表示父子关系，重叠耗时不累加。</div>
    ${spans.length?html`<div class="timeline">${spans.map(s=>{
      const info=s.kind==="model" ? [s.provider+" / "+s.model,s.usage?
        `输入 ${number(s.usage.input)} · 输出 ${number(s.usage.output)} · 缓存 ${number(s.usage.cached)} · 推理 ${number(s.usage.reasoning)}`:"未报告用量"] :
        s.kind==="tool" ? [s.outputBytes==null?"输出大小未知":"输出 "+bytes(s.outputBytes),s.repeated?"同参调用":""] : [];
      const events=flow.events.filter(e=>e.modelId===s.id);
      if(events.length) info.push("已准备 "+events.reduce((n,e)=>n+e.toolIds.length,0)+" 份工具结果");
      return html`<div class="span" data-kind="${s.kind}">
        <div style="padding-left:${depth(s)*12}px"><strong>${kinds[s.kind]}</strong> <code>${s.name}</code>
          ${info.filter(Boolean).map(v=>html`<small>${v}</small>`)}
        </div>
        <div class="gantt" title="开始于 +${s.startMs} ms"><i style="left:${100*s.startMs/total}%;width:${100*s.durationMs/total}%"></i></div>
        <span>${duration(s.durationMs)}</span>${badge(s.status)}</div>`;
    })}</div>`:empty("没有步骤记录","检查框架回调是否传给根调用。")}
  </section>`;
}

export function detail(record,rates,parent) {
  const back=html`<div class="between"><button class="link" id="back">${icon("back")}返回${parent}</button>
    ${record?html`<div class="actions"><button class="btn" data-side="before">设为调整前</button>
      <button class="btn" data-side="after">设为调整后</button></div>`:""}</div>`;
  if(!record) return html`${back}${empty("当前范围内找不到这次运行","日志或时间范围已变化，请返回重新选择。")}`;
  const {run:r,flow:f}=record;
  const {metrics:m,context:c}=report([record],rates);
  const turns=contextTimeline(f);
  const names=new Map(f.sources.map(s=>[s.toolId,s.name]));
  return html`${back}
    <div class="heading"><div class="actions"><h1>${r.name}</h1>${badge(r.status)}</div>
      <div class="caption">${r.app} · ${r.environment} · ${timestamp(r.startedAt)} · <code>${r.traceId}</code></div></div>
    <div class="panel stats">
      ${stat("clock","运行耗时",duration(r.durationMs),`模型 ${m.modelCalls} 次 · 工具 ${m.toolCalls} 次`)}
      ${stat("token","输入 / 输出",m.metered?number(m.input)+" / "+number(m.output):"—",`计量覆盖 ${m.metered}/${m.modelCalls}`)}
      ${stat("cost",m.coverage==="partial"?"已计价部分":"估算费用",usd(m.costUsd),`已计价 ${m.priced}/${m.modelCalls}`)}
      ${stat("context","重复待查",c.completeRuns?bytes(c.reviewBytes):"—",`本地缓存命中记录 ${f.localHits??0} 次`)}
    </div>
    <section class="panel"><div class="between"><h2>工具结果随请求发送</h2>
      <small>${f.transport?`发起 ${f.transport.attempts} · 返回 ${f.transport.returned} · HTTP 异常 ${f.transport.errors}`:"缺少传输统计"}</small></div>
      <p class="caption">只计原文匹配的工具结果。HTTP 请求与下方模型步骤分别观察，不按顺序强行配对。</p>
      ${!c.completeRuns?html`<p class="notice">证据不完整。缺失步骤 ${m.dropped}，缺失事件 ${f.dropped}，未匹配工具消息 ${c.unknownMessages}。请检查出站观测、重试与调用状态。</p>`:""}
      ${turns.map(t=>html`<div class="turn"><b>#${t.requestIndex}</b>
        <div><b>HTTP ${t.httpStatus}</b> · ${bytes(t.matchedBytes)}
          <small>${t.tools.map(tool=>names.get(tool.toolId)+" × "+tool.copies).join(" · ") || "无匹配的工具结果"}${t.unknown?" · 未匹配 "+t.unknown:""}</small>
        </div>
        <div>首次 ${bytes(t.firstSeenBytes)} · 跨请求 ${bytes(t.carriedBytes)} · 同次重复 ${bytes(t.duplicateBytes)}</div>
      </div>`)}
    </section>
    ${waterfall(r,f)}`;
}
