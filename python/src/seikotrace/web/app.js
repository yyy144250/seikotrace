import {snapshot, report, windowed} from "./model.js";
import {overview} from "./overview.js";
import {runs} from "./runs.js";
import {detail} from "./detail.js";
import {contextPage} from "./context.js";
import {cost} from "./cost.js";
import {compare} from "./compare.js";
import {html, icon, options, timestamp, empty} from "./ui.js";

const pages = {
  overview:["运行概览",overview], runs:["运行记录",runs],
  context:["上下文",contextPage], cost:["费用分析",cost],
  compare:["前后对比",compare],
};
const defaults=()=>({status:"",order:"time",query:"",index:0,detail:null,tool:"",
  before:"",after:"",confirmed:false});
const errors = {
  auth:"请从终端重新复制含 # 后半段的完整本机链接。",
  duplicate:"运行编号或请求编号重复。检查是否同时指定了原日志和副本。",
  journal:"请检查日志是否存在、权限是否为 600、格式是否为完整的 v1 JSONL。",
  limit:"日志过大，请按应用或时间拆分后再打开。",
  rates:"请检查价格表的字段、单价和重复的供应商与模型。",
  network:"未能连接本机服务。确认终端中的工作台仍在运行。",
  format:"无法校验这份数据，请核对日志版本和内容。",
};
const logo = html`<div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true">
  <rect width="32" height="32" rx="9" fill="#087e70"/>
  <path stroke="white" stroke-width="3" stroke-linecap="round" d="M8 10h10m-6 6h12M8 22h10"/>
  <circle fill="#a2f6d7" cx="24" cy="10" r="2"/></svg>SeikoTrace</div>`;

export function start(root, read) {
  const state={page:"overview",scope:null,days:0,series:"tokens",dimension:"models",...defaults()};
  let db, updated, error="", busy=false;
  function content() {
    if(!db) return error ? "" : empty("正在读取运行日志","在本机校验数据…");
    if (!db.count) return empty("还没有运行记录","请确认 SDK 已将运行写入指定的 JSONL 文件，完成一次任务后刷新。");
    const [title,page]=pages[state.page];
    const rows=windowed(db.groups.get(state.scope) || [],state.days);
    if (state.detail) return detail(rows.find(r=>r.run.traceId===state.detail),db.rates,title);
    const [app,env,operation]=state.scope.split(" · ");
    return html`<div class="heading between"><div><h1>${title}</h1>
      <div class="caption scope">${app} <span>/</span> ${env} <span>/</span> ${operation}</div></div>
      <div class="segment range">${[[0,"全部"],[1,"24 小时"],[7,"7 天"],[30,"30 天"]].map(([d,label])=>
        html`<button data-days="${d}" aria-pressed="${d===state.days}">${label}</button>`)}</div></div>
      ${rows.length ? page(["runs","compare"].includes(state.page)?{records:rows}:report(rows,db.rates),state,db.rates) : empty("当前范围没有运行","试试选择全部时间。")}`;
  }
  function draw() {
    let view;
    try { view=content(); } catch { error="format"; view=""; }
    root.innerHTML=html`<header><div class="wrap toolbar">
      ${logo}
      ${db?.count ? html`<div class="pick"><select aria-label="应用、环境与操作" id="scope">
        ${options([...db.groups.keys()].map(key=>[key,key]),state.scope)}
      </select>${icon("down")}</div>` : ""}
      <div class="spacer"></div>
      ${db?.demo?html`<span class="demo">模拟计量</span>`:""}
      <span class="source">${error?"读取异常":"本机日志"}${updated?" · "+timestamp(updated,false):""}</span>
      <button class="square" id="refresh" title="刷新日志" aria-label="刷新日志" ${busy?"disabled":""}>${icon("refresh")}</button>
    </div>
    <nav class="wrap" aria-label="工作台">${Object.entries(pages).map(([key,[name]])=>html`<button data-page="${key}" aria-current="${key===state.page?"page":"false"}">${icon(key)}${name}</button>`)}</nav></header>
    <main class="wrap">${error?html`<div role="alert">${updated?"当前仍显示上次读取的记录。":""}${errors[error] || errors.format}</div>`:""}${view}</main>`;
  }
  async function refresh() {
    if (busy) return;
    busy=true;
    draw();
    try {
      const next=snapshot(await read());
      db=next;
      state.confirmed=false;
      if (!db.groups.has(state.scope)) Object.assign(state,defaults(),{scope:db.groups.keys().next().value});
      updated=Date.now();
      error="";
    } catch(e) { error=Object.hasOwn(errors,e.message)?e.message:"network"; }
    busy=false;
    draw();
  }
  root.addEventListener("change",e=>{
    const {id,value}=e.target;
    if (id==="scope") Object.assign(state,defaults(),{scope:value});
    else if(id==="tool") state.tool=value;
    else if(id==="before" || id==="after") {state[id]=value;state.confirmed=false;}
    else if(id==="status" || id==="order") {state[id]=value;state.index=0;}
    else return;
    draw();
    root.querySelector("#"+id)?.focus({preventScroll:true});
  });
  function search(e) {
    if (e.target.id!=="query" || e.isComposing) return;
    const {value,selectionStart,selectionEnd}=e.target;
    Object.assign(state,{query:value,index:0});
    draw();
    const el=root.querySelector("#query");
    el?.focus({preventScroll:true});
    el?.setSelectionRange(selectionStart,selectionEnd);
  }
  root.addEventListener("input",search);
  root.addEventListener("compositionend",search);
  let prior, scroll=0;
  const win=root.ownerDocument.defaultView;
  function back() {
    state.detail=null;
    draw();
    if(scroll) win.scrollTo(0,scroll);
    root.querySelector(prior)?.focus({preventScroll:true});
  }
  root.addEventListener("keydown",e=>{
    if (e.key==="Escape" && state.detail) back();
  });
  root.addEventListener("click",e=>{
    const el=e.target.closest("button") || e.target.closest("tr[data-run]");
    if(!el) return;
    if(el.id==="refresh") return refresh();
    if(el.id==="back") return back();
    if(el.dataset.run) {
      state.detail=el.dataset.run;
      prior=`button[data-run="${state.detail}"]`;
      scroll=win.scrollY;
      draw();
      root.querySelector("#back")?.focus();
      return;
    }
    const {page,days,series,index}=el.dataset;
    if (page) {state.page=page;state.detail=null;}
    else if (days) {state.days=Number(days);state.index=0;state.confirmed=false;}
    else if (el.id==="confirm") state.confirmed=true;
    else if (el.dataset.side && state.detail) {
      state[el.dataset.side]=state.detail;
      Object.assign(state,{detail:null,page:"compare",confirmed:false});
    }
    else if (index) state.index=Number(index);
    else if (series) state.series=series;
    else if (el.dataset.dimension) state.dimension=el.dataset.dimension;
    else return;
    draw();
  });
  return {ready:refresh(),refresh};
}

export async function loadLocal(token) {
  if(!/^[a-f0-9]{64}$/.test(token)) throw Error("auth");
  const response=await fetch("/api/snapshot",{headers:{Authorization:"Bearer "+token},
    cache:"no-store",credentials:"omit",redirect:"error",mode:"same-origin"});
  if(response.status===401 || response.status===403) throw Error("auth");
  if(!response.ok) throw Error(response.status===422?(await response.json()).error:"network");
  return response.json();
}
if(typeof document!=="undefined") start(document.getElementById("root"),()=>loadLocal(location.hash.slice(1)));
