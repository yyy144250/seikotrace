import {html,number,bytes,usd} from "./ui.js";

const issues={
  sample:"每段至少需要 10 次运行，请扩大范围。",
  calls:"有运行未记录模型调用，请核对采集范围。",
  dropped:"有步骤未记录，请检查采集上限。",
  metering:"有调用缺少用量，请核对模型用量上报。",
  pricing:"缺少单价，请补齐价格表。",
  missing_cache:"缓存单价不同，但缺少缓存读取量。",
  local_cache:"存在本地缓存命中，请分开分析。",
  outcome:"包含未成功的运行，请先核对业务结果。",
  model_error:"部分模型调用未成功，请检查失败和重试。",
  model_mix:"模型或调用占比不同，请先核对路由。",
  cache_unknown:"缓存上报不全，输入费用合并展示。",
  context:"上下文记录不全，无法判断工具内容是否重复发送。",
};
const names={uncached:"普通输入",cached:"缓存输入",input:"输入合计",output:"输出"};
const signed=value=>(value>0?"+":value<0?"−":"")+usd(Math.abs(value));
const money=value=>html`<b class="${value>0?"up":value<0?"down":""}">${signed(value)}</b>`;

function lens(label,rows,title) {
  const entry=r=>html`<div class="charge"><div>${title(r)}<small>${usd(r.beforeUsd)} → ${usd(r.afterUsd)}</small></div>
    ${money(r.deltaUsd)}</div>`;
  return html`<div class="lens"><h3>${label}</h3>${rows.slice(0,3).map(entry)}
    ${rows.length>3?html`<details><summary>其余 ${rows.length-3} 项</summary>${rows.slice(3).map(entry)}</details>`:""}</div>`;
}

function lead(t,point) {
  return html`<div class="tool-lead">
    <h3>先看 <code>${t.name}</code>${t.field?html` 的 <code>${t.field.name}</code> 字段`:""}</h3>
    ${point?.("tool",t.name)}${t.field?point?.("field",t.name,t.field.name):""}
    <p>每次运行，工具结果重复发送量从 ${bytes(t.beforeBytes)} 增至 ${bytes(t.afterBytes)}，后段涉及 ${t.affectedRuns} 次运行。</p>
    <p>${t.action==="duplicate"?"检查同一请求是否拼入多份相同的工具结果，保留一份再试。":
      "先只返回摘要和可查询的编号，后续需要细节时再按编号补查。"}</p>
    ${t.field?html`<small>该字段在后段 ${t.field.eligibleRuns} 次可核对的运行中，重复内容按紧凑格式估计为 ${bytes(t.field.reviewCompactBytes)}。字节量无法直接换算成费用。</small>`:""}
  </div>`;
}

function suggestions(d,point) {
  const {before:a,after:b}=d;
  const perRun=key=>number(a[key]/a.runs)+" → "+number(b[key]/b.runs);
  const share=m=>(100*m.cached/m.input).toFixed(1)+"%";
  const hints={
    calls:["模型调用",perRun("modelCalls"),"先检查重试、循环次数和停止条件。"],
    input:["输入 Token",perRun("input"),"对照提示词长度和重复带入的工具结果。"],
    output:["输出 Token",perRun("output"),"检查输出格式，先精简重复描述，保留必需字段。"],
    cache:["缓存占比",share(a)+" → "+share(b),"检查公共提示词前缀是否混入每次都会变化的内容。"],
  };
  return html`<div class="recommend">
    ${d.tools.length?lead(d.tools[0],point):html`<h3>建议先核对</h3>`}
    ${d.tools.length>1?html`<details><summary>其他工具 · ${d.tools.length-1}</summary>${d.tools.slice(1).map(t=>lead(t,point))}</details>`:""}
    ${d.advice.map(key=>{
      const [name,change,action]=hints[key];
      return html`<div class="hint-row"><span>${key==="cache"?"":"每次运行的"}${name} · ${change}</span>
        ${key==="input" && d.tools.length?"":action}</div>`;
    })}
    <small>验证时在「前后对比」中配对相同业务案例，检查成功情况和每次成功成本。</small>
  </div>`;
}

export function diagnosisPanel(d,point) {
  const gaps=d.issues.map(k=>issues[k]).join(" ");
  const {before:a,after:b}=d;
  const volume=Math.abs(d.volumeUsd)>Math.abs(d.unitUsd);
  const main=d.deltaUsd===0?"总费用持平":(volume?"运行次数":"每次运行费用")+"变化影响更大";
  return html`<section class="diagnosis" aria-label="费用归因">
    <div class="between"><h2>${d.deltaUsd===null?"暂时无法拆解费用":main}</h2>
      <small>前段 ${a.runs} 次 · 后段 ${b.runs} 次 · 同一价格表</small></div>
    ${gaps?html`<p class="notice">${gaps}</p>`:""}
    ${d.deltaUsd===null?"":html`<div class="drivers">
      <div>估算总费用 ${money(d.deltaUsd)}<small>${usd(a.costUsd)} → ${usd(b.costUsd)}</small></div>
      <div>次数变化影响 ${money(d.volumeUsd)}<small>按前段每次费用计算</small></div>
      <div>单次费用变化影响 ${money(d.unitUsd)}<small>按后段运行次数计算</small></div>
    </div>
    ${d.advice.length?suggestions(d,point):""}
    <h3>每次运行 ${money(d.perRunDeltaUsd)}</h3>
    <p class="caption">以下三种视角分解同一笔差额，不能跨列相加。各项按变化幅度排序，步骤按模型调用的直属父级归属。</p>
    <div class="lenses">
      ${lens("模型",d.models,r=>html`<code>${r.model}</code> · ${r.provider}`)}
      ${lens("步骤",d.stages,r=>html`<code>${r.name}</code> · ${{model:"模型",tool:"工具",step:"步骤"}[r.kind]}${point?.(r.kind,r.name)}`)}
      ${lens("Token 类型",[...d.tokens].sort((l,r)=>Math.abs(r.deltaUsd)-Math.abs(l.deltaUsd)),r=>names[r.kind])}
    </div>`}
  </section>`;
}
